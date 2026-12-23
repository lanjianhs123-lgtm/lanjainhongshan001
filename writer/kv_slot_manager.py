# -*- coding: utf-8 -*-
"""kv_slot_manager.py — 写作台 / 聊天助手 统一本地模型 KV 槽位协调器。

功能：
  1. 维护共享槽位登记本 data/kv-cache/slot-owner.json 与跨进程文件锁；
  2. 切换章节或切换应用前，若 Slot 0 装着别人现场，先 save 旧现场到 NVMe，再 restore 目标现场（~1 秒）；
  3. 每次生成完成后异步静默 save 最新现场，自动 LRU 清理超出上限的旧快照；
  4. 临时停止本地模型（如切换模式）前先 freeze_active_slot()，重启本地模型 后自动 restore_last_slot()。
"""
import http.client
import json
import os
import pathlib
import re
import threading
import time

KV_CACHE_DIR = pathlib.Path(os.environ.get("LLAMA_KV_CACHE_DIR", str(pathlib.Path(__file__).resolve().parent.parent / "data" / "kv-cache")))
OWNER_FILE = KV_CACHE_DIR / "slot-owner.json"
LOCK_FILE = KV_CACHE_DIR / ".slot.lock"
MAX_SNAPSHOTS = 10
MAX_SNAPSHOT_BYTES = 350 * 1024 * 1024  # 自动清理历史 16 检查点时代膨胀到 >350MB 的旧快照

_THREAD_LOCK = threading.Lock()
_LOADED_IN_MEM = {"owner": "", "at": 0.0, "slot_id_task": None}


def _safe_filename(owner: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9_-]+", "_", str(owner or "default")).strip("_")[:64] or "default"
    return f"{clean}.bin"


class _CrossProcessLock:
    def __init__(self, timeout: float = 8.0, stale_sec: float = 25.0):
        self.timeout = timeout
        self.stale_sec = stale_sec
        self._fd = None

    def __enter__(self):
        KV_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        deadline = time.time() + self.timeout
        while True:
            try:
                self._fd = os.open(str(LOCK_FILE), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(self._fd, f"{os.getpid()}:{time.time()}\n".encode("ascii"))
                return self
            except FileExistsError:
                try:
                    age = time.time() - LOCK_FILE.stat().st_mtime
                    if age > self.stale_sec:
                        LOCK_FILE.unlink(missing_ok=True)
                        continue
                except OSError:
                    pass
                if time.time() >= deadline:
                    return self
                time.sleep(0.08)

    def __exit__(self, exc_type, exc, tb):
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None
            try:
                LOCK_FILE.unlink(missing_ok=True)
            except OSError:
                pass


def read_owner_state() -> dict:
    try:
        if OWNER_FILE.exists():
            data = json.loads(OWNER_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {"owner": "", "filename": "", "n_tokens": 0, "updated_at": 0.0}


def write_owner_state(owner: str, filename: str, n_tokens: int = 0) -> dict:
    KV_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    data = {
        "owner": str(owner or ""),
        "filename": str(filename or ""),
        "n_tokens": int(n_tokens or 0),
        "updated_at": time.time(),
    }
    tmp = OWNER_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, OWNER_FILE)
    return data


def _http_json(host: str, port: int, method: str, path: str, body=None, timeout: float = 20.0):
    conn = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        raw = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if raw is not None else {}
        conn.request(method, path, body=raw, headers=headers)
        resp = conn.getresponse()
        txt = resp.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(txt) if txt.strip() else {}
        except Exception:
            parsed = {"raw": txt[:200]}
        return resp.status, parsed
    finally:
        try:
            conn.close()
        except Exception:
            pass


def get_slot0(host: str = "127.0.0.1", port: int = 8082, timeout: float = 2.0):
    try:
        code, data = _http_json(host, port, "GET", "/slots", timeout=timeout)
        if code == 200 and isinstance(data, list) and data:
            return data[0]
    except Exception:
        pass
    return None


def prune_snapshots(keep_filenames=None):
    keep = set(keep_filenames or [])
    keep.add("chat_primary.bin")
    try:
        if not KV_CACHE_DIR.exists():
            return
        bins = sorted(
            [p for p in KV_CACHE_DIR.glob("*.bin") if p.is_file()],
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        kept = 0
        for p in bins:
            if p.name in keep:
                kept += 1
                continue
            if kept < MAX_SNAPSHOTS:
                kept += 1
            else:
                try:
                    p.unlink()
                except OSError:
                    pass
    except Exception:
        pass


def ensure_slot_for(owner: str, host: str = "127.0.0.1", port: int = 8082) -> dict:
    """在发送推理前确保 Slot 0 装载的是 target owner 的快照；若槽里是别的现场，先存盘再恢复。"""
    t0 = time.time()
    target_file = _safe_filename(owner)
    result = {
        "ok": True,
        "owner": owner,
        "action": "noop",
        "saved_prev": "",
        "restored": False,
        "n_restored": 0,
        "ms": 0,
    }
    with _THREAD_LOCK, _CrossProcessLock():
        slot = get_slot0(host, port)
        if slot is None:
            result["ok"] = False
            result["action"] = "offline"
            return result
        if slot.get("is_processing"):
            result["action"] = "busy_skip"
            return result

        cur_state = read_owner_state()
        cur_owner = cur_state.get("owner") or ""
        cur_file = cur_state.get("filename") or (_safe_filename(cur_owner) if cur_owner else "")
        slot_tokens = int(slot.get("n_prompt_tokens") or slot.get("n_tokens") or 0)
        now_ts = time.time()

        # 情况 1：Slot 0 已经装着目标现场（含刚加载过但尚未发新消息的防抖，杜绝 1 分钟内重复读盘！）
        if cur_owner == owner and (
            slot_tokens > 32
            or (_LOADED_IN_MEM["owner"] == owner and (now_ts - _LOADED_IN_MEM["at"]) < 300)
        ):
            result["action"] = "already_loaded"
            result["n_restored"] = slot_tokens
            result["ms"] = int((time.time() - t0) * 1000)
            return result

        # 情况 2：Slot 0 装着其他现场 -> 先自动存盘挂起旧现场，绝不踩丢！
        if cur_owner and cur_owner != owner and cur_file and slot_tokens > 64:
            try:
                code, sres = _http_json(
                    host, port, "POST", "/slots/0?action=save",
                    body={"filename": cur_file}, timeout=25.0,
                )
                if code == 200:
                    result["saved_prev"] = cur_owner
            except Exception:
                pass

        # 情况 3：目标现场在 NVMe 上已有快照 -> 秒级装回 Slot 0！（自动跳过旧版 >350MB 膨胀脏快照）
        snap_path = KV_CACHE_DIR / target_file
        if snap_path.exists():
            snap_size = snap_path.stat().st_size
            if snap_size > MAX_SNAPSHOT_BYTES:
                try:
                    snap_path.unlink()
                except OSError:
                    pass
            elif snap_size > 1024:
                try:
                    code, rres = _http_json(
                        host, port, "POST", "/slots/0?action=restore",
                        body={"filename": target_file}, timeout=25.0,
                    )
                    if code == 200:
                        n_restored = int(rres.get("n_restored") or 0)
                        result["action"] = "restored"
                        result["restored"] = True
                        result["n_restored"] = n_restored
                        _LOADED_IN_MEM["owner"] = owner
                        _LOADED_IN_MEM["at"] = time.time()
                        write_owner_state(owner, target_file, n_restored)
                        result["ms"] = int((time.time() - t0) * 1000)
                        return result
                except Exception:
                    pass

        # 情况 4：目标现场首次冷启动（无历史快照），登记新归属
        _LOADED_IN_MEM["owner"] = owner
        _LOADED_IN_MEM["at"] = time.time()
        write_owner_state(owner, target_file, 0)
        result["action"] = "cold_start"
        result["ms"] = int((time.time() - t0) * 1000)
        return result


def save_current_slot(owner: str, host: str = "127.0.0.1", port: int = 8082) -> dict:
    """将当前 Slot 0 的 KV 状态保存到 NVMe 快照文件。"""
    t0 = time.time()
    filename = _safe_filename(owner)
    with _THREAD_LOCK, _CrossProcessLock():
        slot = get_slot0(host, port)
        if slot is None or slot.get("is_processing"):
            return {"ok": False, "skipped": True}
        try:
            code, sres = _http_json(
                host, port, "POST", "/slots/0?action=save",
                body={"filename": filename}, timeout=25.0,
            )
            if code == 200:
                n_saved = int(sres.get("n_saved") or slot.get("n_prompt_tokens") or 0)
                write_owner_state(owner, filename, n_saved)
                prune_snapshots(keep_filenames={filename})
                return {
                    "ok": True,
                    "owner": owner,
                    "filename": filename,
                    "n_saved": n_saved,
                    "ms": int((time.time() - t0) * 1000),
                }
            return {"ok": False, "status": code, "resp": sres}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}


def save_current_slot_async(owner: str, host: str = "127.0.0.1", port: int = 8082):
    th = threading.Thread(target=save_current_slot, args=(owner, host, port), daemon=True)
    th.start()
    return th


def freeze_active_slot(host: str = "127.0.0.1", port: int = 8082) -> dict:
    """停 本地模型（如去生图或切换模式）前调用：自动把当前 Slot 0 的活跃现场存盘保护。"""
    cur = read_owner_state()
    owner = cur.get("owner") or "last_active"
    return save_current_slot(owner, host=host, port=port)


def restore_last_slot(host: str = "127.0.0.1", port: int = 8082, wait_ready_sec: float = 45.0) -> dict:
    """本地模型重新拉起后调用：等 /health 就绪后自动把之前挂起存盘的现场装回 Slot 0。"""
    cur = read_owner_state()
    owner = cur.get("owner") or ""
    filename = cur.get("filename") or ""
    if not owner or not filename:
        return {"ok": False, "reason": "no_saved_owner"}
    snap_path = KV_CACHE_DIR / filename
    if not snap_path.exists():
        return {"ok": False, "reason": "snapshot_missing"}

    deadline = time.time() + wait_ready_sec
    while time.time() < deadline:
        try:
            code, _ = _http_json(host, port, "GET", "/health", timeout=1.5)
            if code == 200:
                break
        except Exception:
            pass
        time.sleep(0.8)
    else:
        return {"ok": False, "reason": "health_timeout"}

    return ensure_slot_for(owner, host=host, port=port)


def slot_summary(host: str = "127.0.0.1", port: int = 8082) -> dict:
    cur = read_owner_state()
    snaps = []
    if KV_CACHE_DIR.exists():
        for p in sorted(KV_CACHE_DIR.glob("*.bin"), key=lambda x: x.stat().st_mtime, reverse=True):
            st = p.stat()
            snaps.append({
                "filename": p.name,
                "size_mb": round(st.st_size / (1024 * 1024), 1),
                "mtime": st.st_mtime,
            })
    slot = get_slot0(host, port, timeout=1.0)
    return {
        "owner": cur.get("owner") or "",
        "filename": cur.get("filename") or "",
        "saved_tokens": cur.get("n_tokens") or 0,
        "live_tokens": int(slot.get("n_prompt_tokens") or 0) if slot else 0,
        "busy": bool(slot.get("is_processing")) if slot else False,
        "snapshots": snaps,
    }
