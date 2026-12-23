# -*- coding: utf-8 -*-
"""symchat.py (v5) — 双端同步中文小说创作工作台。

核心能力：
  1. 两级书架：作品分区（共享世界观前置词 + 共享人名表 + 分区共享世界书 + 分区模块）-> 多条会话/分支路线
  2. 多层提示词：总前置词 + 分区专属前置词 + 可点选烧录的提示词模块库
  3. 剧情推演 A/B/C 模块（可开关）：单趟流式无感剥离生成【激进 / 适中 / 退缩】三路选项，点选即续写
  4. 世界书 + 逐轮一句话记忆书 + 单趟现状快照压缩：记忆书永久保存每轮一句话时间线，压缩直接复用记忆书单趟合成精简现状卡（或仅记忆书极速归档）
  5. 防复读与人名拼写护盾：中文标点 DRY 断句 + 关闭 XTC + 流式姓氏拼音漂移拦截

端口 127.0.0.1:8083，只绑回环，由 proxy_writer.py 统一对外并校验令牌。
"""
import copy
import http.client
import json
import os
import pathlib
import queue
import re
import socket
import subprocess
import threading
import time
import uuid

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

try:
    import kv_slot_manager as kv_mgr
except Exception:
    kv_mgr = None

HOST = "127.0.0.1"
PORT = int(os.environ.get("SYMCHAT_PORT", "8083"))
BASE_DIR = pathlib.Path(__file__).resolve().parent
UI_FILE = BASE_DIR / "symchat_ui.html"
ROOT = pathlib.Path(os.environ.get("SYMCHAT_DATA", str(BASE_DIR.parent / "data" / "writer-sessions")))
STORE = ROOT / "threads.json"
THREADS_DIR = ROOT / "threads"
INDEX_FILE = ROOT / "index.json"
STUDIO_FILE = ROOT / "studio.json"
LOCK = threading.Lock()

# 内存写透缓存 + 轻量递增版本号（彻底消除每次轮询全盘重读 578KB JSON 的 I/O 抖动）
_STUDIO_CACHE = None
_THREADS_CACHE = None   # dict[tid -> normalized thread]
_THREADS_REV = 1
_STUDIO_REV = 1
_THREAD_MTIME_SIG = {}  # tid -> updated timestamp written to disk


BACKENDS = {
    "novel": {
        "host": os.environ.get("LOCAL_LLM_HOST", "127.0.0.1"),
        "port": int(os.environ.get("LOCAL_LLM_PORT", "8082")),
        "model": os.environ.get("LOCAL_LLM_MODEL", "local"),
        "name": "本地模型",
        "sub": "llama.cpp · OpenAI 兼容接口",
        "dots": "#5eaa8f",
        "ctx": int(os.environ.get("LOCAL_LLM_CTX", "32768")),
    },
}
SWITCH_GUARD = {"at": 0.0, "target": None}

DEFAULT_SETTINGS = {
    "auto_compact": False,       # 默认手动点击侧栏“压缩”掌控节奏
    "compact_mode": "snapshot",  # snapshot（记忆书+单趟精简现状卡，推荐） | chronicle_only（仅记忆书极速归档）
    "compact_threshold": 4500,   # 超过此活跃字数时，侧栏压缩按钮亮琥珀色提醒
    "keep_recent": 2,            # 压缩后保留最近 2 条消息（最后1轮原文保文风）
    "pure_zh_guard": True,       # 纯简体中文、人名一致与推进防复读护栏
    "auto_fix_names": True,      # 流式人名拼写护盾（拦截如 张SAN -> 张三）
    "enable_choices": False,     # 剧情推演 A/B/C（激进/适中/退缩）开关
    "auto_chronicle": False,     # 每轮对话后自动记录一句话到记忆书（默认关闭省算力且不打断 KV 缓存，压缩时自动批量补录）
    "short_thinking": False,     # 开启短思考理清动作主客体与称呼（预算 200 tok，草稿自动隐藏不进正文）
    "anti_repeat": "balanced",   # balanced | strict_names | creative
    "temperature": 0.68,
    "max_tokens": 4096,
}

# 仅在段落与对话引号处重置 DRY 匹配，绝不在逗号/句号处重置，否则跨逗号照抄前文会被放过
ZH_DRY_BREAKERS = [
    "\n", "\"", "“", "”",
]

SAMPLER_PROFILES = {
    "balanced": {
        "min_p": 0.06,
        "top_p": 0.92,
        "top_k": 24,
        "repeat_penalty": 1.0,
        "repeat_last_n": 0,
        "presence_penalty": 0.06,
        "dry_multiplier": 0.85,
        "dry_base": 1.75,
        "dry_allowed_length": 3,
        "dry_penalty_last_n": 2048,
        "dry_sequence_breakers": ZH_DRY_BREAKERS,
        "xtc_probability": 0.0,
        "xtc_threshold": 0.1,
    },
    "strict_names": {
        "min_p": 0.07,
        "top_p": 0.90,
        "top_k": 20,
        "repeat_penalty": 1.0,
        "repeat_last_n": 0,
        "presence_penalty": 0.04,
        "dry_multiplier": 0.72,
        "dry_base": 1.75,
        "dry_allowed_length": 4,
        "dry_penalty_last_n": 1536,
        "dry_sequence_breakers": ZH_DRY_BREAKERS,
        "xtc_probability": 0.0,
        "xtc_threshold": 0.1,
    },
    "creative": {
        "min_p": 0.05,
        "top_p": 0.94,
        "top_k": 32,
        "repeat_penalty": 1.0,
        "repeat_last_n": 0,
        "presence_penalty": 0.12,
        "dry_multiplier": 0.95,
        "dry_base": 1.75,
        "dry_allowed_length": 3,
        "dry_penalty_last_n": 2048,
        "dry_sequence_breakers": ZH_DRY_BREAKERS,
        "xtc_probability": 0.0,
        "xtc_threshold": 0.1,
    },
}

DEFAULT_MODULES = []  # 空壳预设：请在写作台「前置词与模板」中自由创建自己的提示词模块

CHOICES_START_TAG = "<<<CHOICES>>>"
CHOICES_END_TAG = "<<<END_CHOICES>>>"

CHOICES_PROTOCOL_BLOCK = (
    "【剧情推演选项协议（已开启）】\n"
    "每轮小说正文自然写完后，先空一行，再严格按以下标记额外附上 3 个紧贴结尾瞬间的下一步剧情选项（供作者点选直接续写）：\n"
    f"{CHOICES_START_TAG}\n"
    "A【激进】：<15～35字，主动出击、大胆冒险、正面冲突或打破僵局的下一步动作>\n"
    "B【适中】：<15～35字，稳健试探、巧妙周旋、查探线索或顺势推进的下一步动作>\n"
    "C【退缩】：<15～35字，谨慎隐蔽、暂避锋芒、退守观察或另寻暗路的下一步动作>\n"
    f"{CHOICES_END_TAG}\n"
    "要求：纯简体中文，人物姓名准确，选项之间方向差异鲜明，不要在标记外写任何说明。"
)

STANDALONE_CHOICES_SYSTEM = (
    "你是中文小说互动剧情策划师。请根据提供的最新小说正文结尾，构思 3 个紧贴当下瞬间的下一步剧情发展选项。\n"
    "严格只输出以下格式，不要输出任何多余解释：\n"
    f"{CHOICES_START_TAG}\n"
    "A【激进】：<15～35字，果断冒险、主动出击或正面冲突>\n"
    "B【适中】：<15～35字，稳健试探、周旋收集线索或顺势推进>\n"
    "C【退缩】：<15～35字，谨慎回避、暂避锋芒或另寻暗路>\n"
    f"{CHOICES_END_TAG}"
)

CHRONICLE_SYSTEM_PROMPT = (
    "你是中文长篇小说「记忆书」编纂员。请把给出的每一轮对话（作者指令 + 小说正文）分别浓缩为**一句话高信息密度纪要**，永久收录进记忆书。\n\n"
    "严格规则：\n"
    "1. 每轮只输出一行，严格遵循竖线分隔格式：\n"
    "   R<轮号> | <2~6字小标题> | <3~5个中文关键词用逗号分隔> | <35~75字的一句话核心纪要>\n"
    "2. 一句话纪要必须准确保留：核心人物全名（绝不改写或用英文拼音）、新出场人物性别/身份、关键动作与位置变化、重要物品得失与伏笔结果。\n"
    "3. 绝对忠实原文，不脑补、不续写、不输出寒暄、表头或多余空行。"
)

NOVEL_COMPACT_SYSTEM_PROMPT = (
    "你是专精长篇中文小说连载的剧情状态档案员。每轮剧情时间线已由「一句话记忆书」完整保存，你**无需重复罗列流水账时间线**。\n"
    "你的唯一职责是将「已有现状快照」与「本次归档的记忆书纪要及末尾原文」合并为一份精简、高保真的**现状与断点快照**，供无缝续写：\n\n"
    "严格规则：\n"
    "1. 100% 忠实原文与纪要，绝不脑补、绝不续写、绝不输出寒暄或解释。\n"
    "2. 全文规范简体中文；所有人物全名、称呼与【性别】必须精准无误，严禁出现英文、拼音、谐音或错别字。\n"
    "3. 已解决的旧过渡直接删减，只保留对后续写作仍有直接影响的当前状态，**总字数严格控制在 260～460 字**。\n"
    "4. 严格按以下三个小节输出：\n"
    "【人物现状】（逐个简列已出场重要人物：全名、性别、身份/关系变化、当前所在位置、身心状态与关键随身物品）\n"
    "【设定与未解伏笔】（已确立的关键地名/规矩/势力，以及尚未回收的秘密、约定、威胁与道具，已解的不再保留）\n"
    "【断点衔接】（精确定格在归档末尾最后一刻：时间地点、在场人物、最后一句关键台词与正在进行的动作）"
)


def probe(be, timeout=0.35):
    try:
        c = http.client.HTTPConnection(be["host"], be["port"], timeout=timeout)
        c.request("GET", "/health")
        r = c.getresponse()
        r.read()
        c.close()
        return r.status == 200
    except Exception:
        return False


_MODEL_STATE_CACHE = {"at": 0.0, "data": None, "refreshing": False}
_MODEL_STATE_LOCK = threading.Lock()


def _compute_model_state():
    results = {}
    def _check(key, be):
        results[key] = probe(be)
    ths = [threading.Thread(target=_check, args=(k, b), daemon=True) for k, b in BACKENDS.items()]
    for th in ths:
        th.start()
    for th in ths:
        th.join(timeout=0.5)
    out = []
    for key, be in BACKENDS.items():
        out.append({
            "id": key, "name": be["name"], "sub": be["sub"], "up": bool(results.get(key)),
            "port": be["port"], "color": be["dots"], "ctx": be["ctx"],
        })
    return out


def model_state(force=False):
    now = time.time()
    with _MODEL_STATE_LOCK:
        cached = _MODEL_STATE_CACHE["data"]
        age = now - _MODEL_STATE_CACHE["at"]
        if not force and cached is not None and age < 4.0:
            return cached
        if not force and cached is not None and not _MODEL_STATE_CACHE["refreshing"]:
            _MODEL_STATE_CACHE["refreshing"] = True
            def _bg():
                try:
                    fresh = _compute_model_state()
                    with _MODEL_STATE_LOCK:
                        _MODEL_STATE_CACHE["data"] = fresh
                        _MODEL_STATE_CACHE["at"] = time.time()
                finally:
                    with _MODEL_STATE_LOCK:
                        _MODEL_STATE_CACHE["refreshing"] = False
            threading.Thread(target=_bg, daemon=True).start()
            return cached
    fresh = _compute_model_state()
    with _MODEL_STATE_LOCK:
        _MODEL_STATE_CACHE["data"] = fresh
        _MODEL_STATE_CACHE["at"] = time.time()
    return fresh


def active_key():
    ms = {m["id"]: m["up"] for m in model_state()}
    for k in ("novel", "deepseek"):
        if ms.get(k):
            return k
    return None


def estimate_tokens(text):
    if not text:
        return 0
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    other = len(text) - cjk
    return int(round(cjk * 0.72 + other * 0.34))


def dedup_str_list(items):
    out = []
    seen = set()
    for item in (items or []):
        s = str(item or "").strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)
    return out


# ---------------- Studio（总前置词 + 分区 + 世界书 + 模块库） ----------------
def normalize_wb_entry(e):
    if not isinstance(e, dict):
        e = {}
    raw_keys = e.get("keys")
    if isinstance(raw_keys, str):
        keys = dedup_str_list(re.split(r"[,，、;\s]+", raw_keys))
    else:
        keys = dedup_str_list(raw_keys)
    return {
        "id": str(e.get("id") or ("wb_" + uuid.uuid4().hex[:8])).strip(),
        "title": str(e.get("title") or "未命名词条").strip() or "未命名词条",
        "keys": keys,
        "content": str(e.get("content") or "").strip(),
        "always": bool(e.get("always", False)),
        "enabled": bool(e.get("enabled", True)),
    }


def normalize_zone(z):
    now = time.time()
    if not isinstance(z, dict):
        z = {}
    wb = []
    seen_wb = set()
    for item in (z.get("worldbook") or []):
        ne = normalize_wb_entry(item)
        if ne["id"] not in seen_wb:
            seen_wb.add(ne["id"])
            wb.append(ne)
    return {
        "id": str(z.get("id") or uuid.uuid4().hex[:10]).strip(),
        "name": str(z.get("name") or "未命名分区").strip() or "未命名分区",
        "desc": str(z.get("desc") or "").strip(),
        "prompt": str(z.get("prompt") or ""),
        "glossary": dedup_str_list(z.get("glossary")),
        "module_ids": dedup_str_list(z.get("module_ids")),
        "worldbook": wb,
        "created": float(z.get("created") or now),
        "updated": float(z.get("updated") or now),
    }


def normalize_module(m):
    if not isinstance(m, dict):
        m = {}
    return {
        "id": str(m.get("id") or ("mod_" + uuid.uuid4().hex[:8])).strip(),
        "name": str(m.get("name") or "未命名模块").strip() or "未命名模块",
        "category": str(m.get("category") or "通用").strip() or "通用",
        "content": str(m.get("content") or ""),
    }


def default_studio():
    now = time.time()
    return {
        "global_prompt": "",
        "use_global_prompt": True,
        "zones": [
            normalize_zone({
                "id": "default", "name": "默认书架", "desc": "未分类章节与随笔",
                "created": now, "updated": now,
            })
        ],
        "modules": copy.deepcopy(DEFAULT_MODULES),
    }


def normalize_studio(st):
    if not isinstance(st, dict):
        st = default_studio()
    out = {
        "global_prompt": str(st.get("global_prompt") or ""),
        "use_global_prompt": bool(st.get("use_global_prompt", True)),
        "zones": [],
        "modules": [],
    }
    seen_z = set()
    for z in (st.get("zones") or []):
        nz = normalize_zone(z)
        if nz["id"] not in seen_z:
            seen_z.add(nz["id"])
            out["zones"].append(nz)
    if "default" not in seen_z:
        now = time.time()
        out["zones"].insert(0, normalize_zone({
            "id": "default", "name": "默认书架", "desc": "未分类章节与随笔",
            "created": now, "updated": now,
        }))

    seen_m = set()
    raw_mods = st.get("modules")
    if raw_mods is None:
        raw_mods = copy.deepcopy(DEFAULT_MODULES)
    for m in raw_mods:
        nm = normalize_module(m)
        if nm["id"] not in seen_m:
            seen_m.add(nm["id"])
            out["modules"].append(nm)

    valid_mids = {m["id"] for m in out["modules"]}
    for z in out["zones"]:
        z["module_ids"] = [mid for mid in z["module_ids"] if mid in valid_mids]
    return out


def load_studio():
    global _STUDIO_CACHE
    if _STUDIO_CACHE is not None:
        return copy.deepcopy(_STUDIO_CACHE)
    if STUDIO_FILE.exists():
        try:
            raw = json.loads(STUDIO_FILE.read_text(encoding="utf-8"))
            _STUDIO_CACHE = normalize_studio(raw)
            return copy.deepcopy(_STUDIO_CACHE)
        except Exception:
            pass
    st = default_studio()
    save_studio(st)
    return copy.deepcopy(st)


def save_studio(st):
    global _STUDIO_CACHE, _STUDIO_REV
    ROOT.mkdir(parents=True, exist_ok=True)
    st = normalize_studio(st)
    tmp = STUDIO_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(st, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, STUDIO_FILE)
    _STUDIO_CACHE = copy.deepcopy(st)
    _STUDIO_REV += 1
    return st


def find_zone(studio, zone_id):
    for z in studio["zones"]:
        if z["id"] == zone_id:
            return z
    return studio["zones"][0]


# ---------------- Thread 存储（含 chronicle 记忆书与 last_choices） ----------------
def normalize_chronicle_item(item, fallback_idx=1):
    if not isinstance(item, dict):
        item = {}
    raw_keys = item.get("keys")
    if isinstance(raw_keys, str):
        keys = dedup_str_list(re.split(r"[,，、;\s]+", raw_keys))
    else:
        keys = dedup_str_list(raw_keys)
    mr = item.get("msg_range")
    if not (isinstance(mr, list) and len(mr) == 2):
        mr = None
    return {
        "id": str(item.get("id") or ("ch_" + uuid.uuid4().hex[:8])).strip(),
        "round_idx": int(item.get("round_idx") or fallback_idx),
        "msg_range": mr,
        "tag": str(item.get("tag") or "剧情记录").strip() or "剧情记录",
        "keys": keys,
        "summary": str(item.get("summary") or "").strip(),
        "created": float(item.get("created") or time.time()),
    }


def normalize_choices(choices):
    out = []
    if not isinstance(choices, list):
        return out
    default_tones = {"A": "激进", "B": "适中", "C": "退缩"}
    for idx, c in enumerate(choices[:3]):
        if not isinstance(c, dict):
            continue
        key = str(c.get("key") or ("ABC"[idx])).strip().upper()[:1]
        if key not in ("A", "B", "C"):
            key = "ABC"[idx]
        tone = str(c.get("tone") or default_tones.get(key, "")).strip()
        txt = str(c.get("text") or "").strip()
        if txt:
            out.append({"key": key, "tone": tone, "text": txt})
    return out


def normalize_thread(t, valid_zone_ids=None, valid_module_ids=None):
    if not isinstance(t, dict):
        t = {}
    t.setdefault("id", uuid.uuid4().hex[:12])
    t.setdefault("title", "新章节")
    zid = str(t.get("zone_id") or "default").strip() or "default"
    if valid_zone_ids is not None and zid not in valid_zone_ids:
        zid = "default"
    t["zone_id"] = zid

    msgs = t.get("messages")
    if not isinstance(msgs, list):
        msgs = []
    t["messages"] = msgs

    now = time.time()
    t.setdefault("created", now)
    t.setdefault("updated", now)
    t["memory"] = str(t.get("memory") or "")
    upto = int(t.get("memory_upto") or 0)
    if upto < 0:
        upto = 0
    if upto > len(msgs):
        upto = len(msgs)
    if not t["memory"].strip() and not (t.get("chronicle") or []):
        upto = 0
    t["memory_upto"] = upto
    t.setdefault("memory_updated", 0)

    chron = []
    seen_c = set()
    for idx, item in enumerate(t.get("chronicle") or [], 1):
        nc = normalize_chronicle_item(item, idx)
        if nc["summary"] and nc["id"] not in seen_c:
            seen_c.add(nc["id"])
            chron.append(nc)
    t["chronicle"] = chron
    t["last_choices"] = normalize_choices(t.get("last_choices") or [])

    t["glossary"] = dedup_str_list(t.get("glossary"))
    mids = dedup_str_list(t.get("module_ids"))
    if valid_module_ids is not None:
        mids = [m for m in mids if m in valid_module_ids]
    t["module_ids"] = mids

    corr = t.get("corrections")
    if not isinstance(corr, dict):
        corr = {}
    t["corrections"] = {
        str(k).strip(): str(v).strip()
        for k, v in corr.items()
        if str(k).strip() and str(v).strip()
    }

    st = copy.deepcopy(DEFAULT_SETTINGS)
    if isinstance(t.get("settings"), dict):
        for k in DEFAULT_SETTINGS:
            if k in t["settings"] and t["settings"][k] is not None:
                st[k] = t["settings"][k]
    if st.get("compact_mode") not in ("snapshot", "chronicle_only"):
        st["compact_mode"] = "snapshot"
    t["settings"] = st
    return t


def _thread_file(tid):
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", str(tid or ""))[:48] or "unknown"
    return THREADS_DIR / f"{safe}.json"


def _write_thread_file(t):
    THREADS_DIR.mkdir(parents=True, exist_ok=True)
    fp = _thread_file(t["id"])
    tmp = fp.with_suffix(".tmp")
    tmp.write_text(json.dumps(t, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, fp)


def _write_index_file(threads_map):
    ROOT.mkdir(parents=True, exist_ok=True)
    items = []
    for t in sorted(threads_map.values(), key=lambda x: x.get("updated", 0), reverse=True):
        items.append({
            "id": t["id"],
            "zone_id": t.get("zone_id", "default"),
            "title": t.get("title", ""),
            "updated": t.get("updated", 0),
        })
    tmp = INDEX_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps({"version": 2, "threads": items}, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, INDEX_FILE)


def _ensure_threads_loaded(studio=None):
    global _THREADS_CACHE, _THREAD_MTIME_SIG
    if _THREADS_CACHE is not None:
        return _THREADS_CACHE
    valid_z = {z["id"] for z in studio["zones"]} if studio else None
    valid_m = {m["id"] for m in studio["modules"]} if studio else None
    loaded = {}
    # 1) 优先从新版分文件目录加载
    if THREADS_DIR.exists():
        for fp in THREADS_DIR.glob("*.json"):
            try:
                raw = json.loads(fp.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    nt = normalize_thread(raw, valid_z, valid_m)
                    loaded[nt["id"]] = nt
                    _THREAD_MTIME_SIG[nt["id"]] = (nt.get("updated", 0), len(nt.get("messages") or []), len(nt.get("memory") or ""))
            except Exception:
                continue
    # 2) 若尚未迁移且存在旧版单文件 threads.json，无损迁移到分文件并留 .bak 备份
    if not loaded and STORE.exists():
        try:
            raw_list = json.loads(STORE.read_text(encoding="utf-8"))
            if isinstance(raw_list, list):
                THREADS_DIR.mkdir(parents=True, exist_ok=True)
                for item in raw_list:
                    nt = normalize_thread(item, valid_z, valid_m)
                    loaded[nt["id"]] = nt
                    _write_thread_file(nt)
                    _THREAD_MTIME_SIG[nt["id"]] = (nt.get("updated", 0), len(nt.get("messages") or []), len(nt.get("memory") or ""))
                _write_index_file(loaded)
                bak = STORE.with_suffix(".json.bak")
                if not bak.exists():
                    bak.write_bytes(STORE.read_bytes())
        except Exception:
            pass
    _THREADS_CACHE = loaded
    return _THREADS_CACHE


def load(studio=None):
    cache = _ensure_threads_loaded(studio)
    return [copy.deepcopy(t) for t in cache.values()]


def save(data):
    global _THREADS_CACHE, _THREADS_REV, _THREAD_MTIME_SIG
    ROOT.mkdir(parents=True, exist_ok=True)
    THREADS_DIR.mkdir(parents=True, exist_ok=True)
    prev = _THREADS_CACHE if _THREADS_CACHE is not None else {}
    next_map = {}
    for item in (data or []):
        tid = item["id"]
        next_map[tid] = copy.deepcopy(item)
        sig = (item.get("updated", 0), len(item.get("messages") or []), len(item.get("memory") or ""), item.get("memory_upto", 0), len(item.get("chronicle") or ""), item.get("title", ""), item.get("zone_id", ""))
        if tid not in prev or _THREAD_MTIME_SIG.get(tid) != sig or prev.get(tid) != item:
            _write_thread_file(item)
            _THREAD_MTIME_SIG[tid] = sig
    # 删除已移除的章节单文件
    for old_tid in list(prev.keys()):
        if old_tid not in next_map:
            try:
                _thread_file(old_tid).unlink(missing_ok=True)
            except OSError:
                pass
            _THREAD_MTIME_SIG.pop(old_tid, None)
    _THREADS_CACHE = next_map
    _write_index_file(next_map)
    _THREADS_REV += 1


# ---------------- 提示词层级 + 世界书 + 记忆书智能装配 ----------------
def effective_glossary(zone, thread):
    return dedup_str_list((zone.get("glossary") or []) + (thread.get("glossary") or []))


def effective_modules(studio, zone, thread):
    mod_map = {m["id"]: m for m in studio["modules"]}
    ids = dedup_str_list((zone.get("module_ids") or []) + (thread.get("module_ids") or []))
    return [mod_map[i] for i in ids if i in mod_map]


def select_worldbook_and_chronicle(zone, thread, incoming_messages=None):
    """检索本次需要注入的分区世界书词条与逐轮一句话记忆书条目（区分静态前缀与动态召回，保护 KV 缓存）。

    策略：
    - 分区世界书：常驻词条放静态前缀；非常驻关键词命中放当轮动态召回，绝不破坏历史 KV 前缀。
    - 逐轮一句话记忆书：
      * 仅把“已归档轮次”（msg_range[1] < memory_upto）或手动条目放进静态前缀（未压缩轮次原文已在对话中，
        不重复喂前缀，既防复读又让两次压缩之间 KV 前缀 100% 稳定）；
      * 已归档条目 <= 25 条时全量固定；> 25 条时最新 20 条固定 + 关键词召回旧条放动态召回。
    """
    msgs = incoming_messages if incoming_messages is not None else (thread.get("messages") or [])
    scan_text = "\n".join((m.get("content") or "") for m in msgs[-3:])
    upto = int(thread.get("memory_upto") or 0)

    # 1. 分区世界书（静态常驻 vs 动态触发）
    wb_all = zone.get("worldbook") or []
    wb_static = []
    wb_dynamic = []
    for e in wb_all:
        if not e.get("enabled", True) or not (e.get("content") or "").strip():
            continue
        if e.get("always"):
            wb_static.append((e, "常驻"))
        else:
            hit_k = next((k for k in (e.get("keys") or []) if k and k in scan_text), None)
            if hit_k:
                wb_dynamic.append((e, f"触发:{hit_k}"))

    # 2. 逐轮一句话记忆书（只把已归档或手动条目放入记忆书注入；活跃原文已在对话里）
    chron_all = thread.get("chronicle") or []
    archived_chron = []
    for c in chron_all:
        mr = c.get("msg_range")
        if isinstance(mr, list) and len(mr) == 2:
            if upto > 0 and int(mr[1]) < upto:
                archived_chron.append(c)
        else:
            archived_chron.append(c)

    chron_static = []
    chron_dynamic = []
    if len(archived_chron) <= 25:
        chron_static = list(archived_chron)
    else:
        older = archived_chron[:-20]
        chron_static = archived_chron[-20:]
        scored = []
        for c in older:
            hits = 0
            for k in (c.get("keys") or []):
                if k and k in scan_text:
                    hits += 2
            if c.get("tag") and c["tag"] in scan_text:
                hits += 1
            if hits > 0:
                scored.append((hits, c))
        scored.sort(key=lambda x: (-x[0], x[1]["round_idx"]))
        chron_dynamic = sorted([x[1] for x in scored[:8]], key=lambda c: c["round_idx"])

    return wb_static, wb_dynamic, chron_static, chron_dynamic


def assemble_prompt_layers(studio, zone, thread, incoming_messages=None, include_choices_protocol=False):
    st = thread["settings"]
    g_prompt = (studio.get("global_prompt") or "").strip() if studio.get("use_global_prompt", True) else ""
    z_prompt = (zone.get("prompt") or "").strip()
    mods = effective_modules(studio, zone, thread)
    glossary = effective_glossary(zone, thread)
    memory = (thread.get("memory") or "").strip()
    upto = int(thread.get("memory_upto") or 0)
    wb_static, wb_dynamic, chron_static, chron_dynamic = select_worldbook_and_chronicle(
        zone, thread, incoming_messages
    )
    wb_picked = wb_static + wb_dynamic
    chron_picked = chron_dynamic + chron_static
    recalled_count = len(chron_dynamic)

    guard_lines = []
    if st.get("pure_zh_guard", True) or glossary:
        guard_lines.append("【写作规范与人物名锁定】")
        if st.get("pure_zh_guard", True):
            guard_lines.append(
                "- 全文严格使用规范简体中文，严禁在中文正文、对话或人物姓名中混入英文单词、"
                "拼音字母、大小写拉丁字符或乱码（除非剧情本身明确设定为外文）。"
            )
            guard_lines.append(
                "- 每次续写直接推进后续新动作、新对话或新情节，不要复述或照抄前文已写过的段落与台词。"
            )
        if glossary:
            guard_lines.append(
                "- 以下人物姓名与专有名词必须逐字精准拼写，严禁篡改、音译、谐音或中英混写："
                + "、".join(glossary)
            )
    guard_text = "\n".join(guard_lines).strip()

    spec_blocks = []
    if g_prompt:
        spec_blocks.append("【总写作前置设定】\n" + g_prompt)
    if z_prompt:
        spec_blocks.append(f"【作品分区设定：{zone['name']}】\n" + z_prompt)
    if mods:
        mod_lines = [f"【附加写作模块：{m['name']}】\n{m['content'].strip()}" for m in mods if m["content"].strip()]
        if mod_lines:
            spec_blocks.append("\n\n".join(mod_lines))
    if guard_text:
        spec_blocks.append(guard_text)
    # 选项 A/B/C 协议绝不塞进 system 前置词，改由 build_chat_messages 附在末轮 user 尾部，
    # 避免开关选项 A/B/C 时破坏前面 2 万+ token 的 KV 缓存导致整段重读！

    # 静态固定前缀：常驻世界书 + 已归档记忆书 + 六维状态快照（两次压缩之间逐字节不变，保护 KV 缓存）
    memory_blocks = []
    if wb_static:
        wb_lines = [f"- 【{e['title']}】{e['content']}" for e, _reason in wb_static]
        memory_blocks.append("【世界书常驻设定（请严格遵守）】\n" + "\n".join(wb_lines))

    if chron_static:
        ch_lines = [f"第{c['round_idx']}轮[{c['tag']}]：{c['summary']}" for c in chron_static]
        memory_blocks.append(
            f"【记忆书 · 已归档纪要（共 {len(chron_static)} 条，续写时请严格承接这些已发生事实，勿复述）】\n"
            + "\n".join(ch_lines)
        )

    if memory and upto > 0:
        memory_blocks.append(
            f"【前情现状与断点档案（前 {upto} 段已压缩归档，续写时请无缝承接人物现状、未解伏笔与断点画面，勿复述本档案）】\n"
            + memory
        )
    elif memory:
        memory_blocks.append("【故事大纲与前情档案（续写时请严格遵循，勿复述本档案）】\n" + memory)

    # 动态召回内容（关键词触发的世界书与早期纪要），只附在当轮最后一条 user 末尾，不破坏历史 KV 缓存
    dynamic_blocks = []
    if wb_dynamic:
        wb_dlines = [f"- 【{e['title']}】{e['content']}" for e, _reason in wb_dynamic]
        dynamic_blocks.append("【本轮触发世界书设定】\n" + "\n".join(wb_dlines))
    if chron_dynamic:
        ch_dlines = [f"第{c['round_idx']}轮[{c['tag']}]：{c['summary']}" for c in chron_dynamic]
        dynamic_blocks.append("【本轮召回早期记忆】\n" + "\n".join(ch_dlines))
    dynamic_recall_text = "\n\n".join(dynamic_blocks)

    mem_bundle = "\n\n".join(memory_blocks)

    # 固定一致的消息结构：无论总前置词是否为空，spec_blocks 始终位于 system 角色，
    # 彻底避免修改/清空总前置词时发生 system <-> template_preserve 结构翻转导致全量 KV 缓存失效。
    mode = "system"
    system_text = "\n\n".join(spec_blocks)
    preamble_text = mem_bundle

    summary = {
        "mode": mode,
        "has_global": bool(g_prompt),
        "zone_id": zone["id"],
        "zone_name": zone["name"],
        "has_zone_prompt": bool(z_prompt),
        "active_modules": [{"id": m["id"], "name": m["name"], "category": m["category"]} for m in mods],
        "glossary_count": len(glossary),
        "merged_glossary": glossary,
        "worldbook_triggered": [{"id": e["id"], "title": e["title"], "reason": r} for e, r in wb_picked],
        "chronicle_total": len(thread.get("chronicle") or []),
        "chronicle_used": len(chron_picked),
        "chronicle_recalled": recalled_count,
        "choices_enabled": bool(include_choices_protocol),
        "dynamic_recall_text": dynamic_recall_text,
        "est_prompt_overhead_tokens": estimate_tokens(system_text) + estimate_tokens(preamble_text) + estimate_tokens(dynamic_recall_text),
    }
    return system_text, preamble_text, summary


def find_unrecorded_pairs(thread, upto_limit=None):
    """找出 thread['messages'] 中尚未记入记忆书 chronicle 的 (user, assistant) 问答回合。"""
    msgs = thread.get("messages") or []
    limit = len(msgs) if upto_limit is None else min(len(msgs), int(upto_limit))
    covered_end = -1
    for c in (thread.get("chronicle") or []):
        mr = c.get("msg_range")
        if isinstance(mr, list) and len(mr) == 2:
            covered_end = max(covered_end, int(mr[1]))

    pairs = []
    i = max(0, covered_end + 1)
    while i < limit:
        if msgs[i].get("role") == "user":
            if i + 1 < limit and msgs[i + 1].get("role") == "assistant":
                pairs.append((i, i + 1, msgs[i].get("content") or "", msgs[i + 1].get("content") or ""))
                i += 2
                continue
        elif msgs[i].get("role") == "assistant":
            pairs.append((i, i, "（续写）", msgs[i].get("content") or ""))
        i += 1
    return pairs


def thread_stats(t, studio=None):
    t = normalize_thread(t)
    msgs = t["messages"]
    upto = t["memory_upto"]
    total_chars = sum(len(m.get("content") or "") for m in msgs)
    active_msgs = msgs[upto:]
    active_chars = sum(len(m.get("content") or "") for m in active_msgs)
    mem_chars = len(t["memory"])

    overhead = 0
    prompt_info = None
    if studio is not None:
        zone = find_zone(studio, t["zone_id"])
        sys_txt, pre_txt, prompt_info = assemble_prompt_layers(
            studio, zone, t, incoming_messages=msgs,
            include_choices_protocol=bool(t["settings"].get("enable_choices", False)),
        )
        overhead = estimate_tokens(sys_txt) + estimate_tokens(pre_txt)
    else:
        overhead = estimate_tokens(t["memory"])

    est_ctx_tokens = overhead + sum(estimate_tokens(m.get("content") or "") + 6 for m in active_msgs)
    st = t["settings"]
    threshold = int(st.get("compact_threshold") or 4500)
    keep_recent = max(0, int(st.get("keep_recent") if st.get("keep_recent") is not None else 2))
    can_compact_count = max(0, len(active_msgs) - keep_recent)
    need_hint = bool(threshold > 0 and active_chars >= threshold and can_compact_count >= 1)
    should_auto_compact = bool(st.get("auto_compact") and need_hint and can_compact_count >= 2)
    unrecorded_rounds = len(find_unrecorded_pairs(t))
    return {
        "msg_count": len(msgs),
        "total_chars": total_chars,
        "active_count": len(active_msgs),
        "active_chars": active_chars,
        "memory_chars": mem_chars,
        "memory_upto": upto,
        "chronicle_count": len(t.get("chronicle") or []),
        "unrecorded_rounds": unrecorded_rounds,
        "est_tokens": est_ctx_tokens,
        "can_compact_count": can_compact_count,
        "need_compact_hint": need_hint,
        "should_compact": should_auto_compact,
        "prompt_info": prompt_info,
    }


# ---------------- 人名拼写护盾（Name Shield） ----------------
class NameShield:
    def __init__(self, glossary=None, corrections=None, enabled=True):
        self.enabled = bool(enabled)
        self.glossary = dedup_str_list(glossary)
        self.corrections = dict(corrections or {})
        self.fixes = []
        self._buf = ""

        surname_map = {}
        for name in self.glossary:
            pure = re.split(r"[（(\s]", name, 1)[0].strip()
            if 2 <= len(pure) <= 4 and all("\u4e00" <= ch <= "\u9fff" for ch in pure):
                sur = pure[0]
                surname_map.setdefault(sur, []).append(pure)
        self.unique_surnames = {s: arr[0] for s, arr in surname_map.items() if len(set(arr)) == 1}

        self._regexes = []
        for bad in sorted(self.corrections.keys(), key=len, reverse=True):
            good = self.corrections[bad]
            if bad and good and bad != good:
                self._regexes.append((re.compile(re.escape(bad)), good))
        if self.unique_surnames:
            surs = "".join(re.escape(s) for s in self.unique_surnames.keys())
            self._latin_re = re.compile(r"([" + surs + r"])([A-Za-z]{1,6})(?![A-Za-z0-9_])")
        else:
            self._latin_re = None

        self._tail_hold = 10
        if self.corrections:
            self._tail_hold = max(self._tail_hold, max(len(k) for k in self.corrections) + 2)

    def _apply(self, text):
        if not self.enabled or not text:
            return text
        out = text
        for rgx, good in self._regexes:
            def _rep(m, g=good):
                self.fixes.append((m.group(0), g))
                return g
            out = rgx.sub(_rep, out)
        if self._latin_re:
            def _rep_latin(m):
                sur = m.group(1)
                good = self.unique_surnames.get(sur)
                if not good:
                    return m.group(0)
                self.fixes.append((m.group(0), good))
                return good
            out = self._latin_re.sub(_rep_latin, out)
        return out

    def feed(self, chunk):
        if not self.enabled or (not self._regexes and not self._latin_re):
            return chunk
        self._buf += chunk
        if len(self._buf) <= self._tail_hold:
            return ""
        split_at = len(self._buf) - self._tail_hold
        while split_at > 0 and self._buf[split_at].isascii() and self._buf[split_at].isalpha():
            split_at -= 1
        if split_at <= 0:
            return ""
        head = self._buf[:split_at]
        self._buf = self._buf[split_at:]
        return self._apply(head)

    def flush(self):
        if not self._buf:
            return ""
        rem = self._buf
        self._buf = ""
        return self._apply(rem)


# ---------------- A/B/C 剧情选项流式无感剥离与解析 ----------------
def parse_choices_block(raw_text):
    if not raw_text:
        return []
    txt = raw_text.replace(CHOICES_START_TAG, "").replace(CHOICES_END_TAG, "").strip()
    default_tones = {"A": "激进", "B": "适中", "C": "退缩"}
    found = {}
    for line in txt.splitlines():
        s = line.strip()
        if not s:
            continue
        # 兼容 A【激进】：xxx / A(激进): xxx / A. 激进：xxx / A：xxx
        m = re.match(
            r"^(?:[\*\-\d\.\s]*)([ABCabc])(?:\s*[【\[\(（]\s*([^】\]\)）]{1,8})\s*[】\]\)）])?\s*[:：\.\-、]?\s*(.+)$",
            s,
        )
        if not m:
            continue
        key = m.group(1).upper()
        tone = (m.group(2) or "").strip()
        body = m.group(3).strip().strip("<>《》")
        if not tone:
            m2 = re.match(r"^(激进|适中|退缩|稳健|保守|冒险)\s*[:：\-—]\s*(.+)$", body)
            if m2:
                tone = m2.group(1)
                body = m2.group(2).strip()
            else:
                tone = default_tones.get(key, "")
        if body:
            found[key] = {"key": key, "tone": tone, "text": body}
    return [found[k] for k in ("A", "B", "C") if k in found]


class ChoiceStreamSplitter:
    """在流式输出期间拦截 <<<CHOICES>>>...<<<END_CHOICES>>>，防止选项标记混入正文。"""

    def __init__(self, enabled=False):
        self.enabled = bool(enabled)
        self.in_choices = False
        self.just_entered = False
        self._buf = ""
        self.choices_raw = ""
        self._tag = CHOICES_START_TAG
        self._alt_re = re.compile(r"\n\s*A\s*[【\[\(（]\s*(?:激进|冒险|大胆)")

    def feed(self, chunk):
        self.just_entered = False
        if not self.enabled:
            return chunk
        if self.in_choices:
            self.choices_raw += chunk
            return ""
        self._buf += chunk
        # 1) 命中标准起点标记
        idx = self._buf.find(self._tag)
        if idx >= 0:
            prose = self._buf[:idx].rstrip()
            self.choices_raw = self._buf[idx:]
            self._buf = ""
            self.in_choices = True
            self.just_entered = True
            return prose
        # 2) 容错命中常见无标记格式 \nA【激进】
        m = self._alt_re.search(self._buf)
        if m:
            prose = self._buf[:m.start()].rstrip()
            self.choices_raw = self._buf[m.start():]
            self._buf = ""
            self.in_choices = True
            self.just_entered = True
            return prose
        # 保留足够短的尾部防跨 chunk 劈开 <<<CHOICES>>>（18 字符）
        hold = 18
        if len(self._buf) <= hold:
            return ""
        emit = self._buf[:-hold]
        self._buf = self._buf[-hold:]
        return emit

    def flush(self):
        self.just_entered = False
        if not self.enabled or self.in_choices:
            return ""
        rem = self._buf
        self._buf = ""
        # 兜底检查尾巴里是否藏有选项块
        idx = rem.find(self._tag)
        if idx >= 0:
            self.in_choices = True
            self.choices_raw = rem[idx:]
            return rem[:idx].rstrip()
        m = self._alt_re.search(rem)
        if m:
            self.in_choices = True
            self.choices_raw = rem[m.start():]
            return rem[:m.start()].rstrip()
        return rem

    def parsed_choices(self):
        return parse_choices_block(self.choices_raw)


# ---------------- 构造发送给 llama-server 的完整消息列表 ----------------
def build_chat_messages(studio, zone, thread, incoming_messages):
    t = normalize_thread(thread)
    msgs = list(incoming_messages or t["messages"] or [])
    upto = int(t.get("memory_upto") or 0)
    has_archived = bool(upto > 0 and (t.get("memory", "").strip() or (t.get("chronicle") or [])))

    if not has_archived or upto > len(msgs):
        active = msgs
    else:
        active = msgs[upto:]

    # 从已落盘历史中建立 (role, content.strip()) -> (_raw_content, _raw_reasoning) 兜底表
    stored_raw_map = {}
    for sm in (t.get("messages") or []):
        if sm.get("role") == "assistant" and ("_raw_content" in sm or "_raw_reasoning" in sm):
            key_c = (sm.get("content") or "").strip()
            if key_c:
                stored_raw_map[key_c] = (sm.get("_raw_content"), sm.get("_raw_reasoning"))

    clean_active = []
    for m in active:
        role = m.get("role")
        content = m.get("content") or ""
        if role == "user":
            clean_active.append({"role": role, "content": content})
        elif role == "assistant":
            raw_c = m.get("_raw_content")
            raw_r = m.get("_raw_reasoning")
            if raw_c is None and raw_r is None:
                hit = stored_raw_map.get(content.strip())
                if hit:
                    raw_c, raw_r = hit
            # 只有当正文未被用户手工改写时，才用原始逐字节内容/思考草稿回传，确保 DeltaNet/KV 缓存 100% 命中
            unmodified = (raw_c is not None and raw_c.strip() == content.strip())
            item = {"role": "assistant", "content": raw_c if unmodified else content}
            if raw_r and (unmodified or raw_c is None):
                item["reasoning_content"] = raw_r
            clean_active.append(item)

    if clean_active and clean_active[0]["role"] == "assistant":
        clean_active.insert(0, {"role": "user", "content": "（承接前情正文）"})

    enable_choices = bool(t["settings"].get("enable_choices", False))
    system_text, preamble_text, prompt_summary = assemble_prompt_layers(
        studio, zone, t, incoming_messages=msgs, include_choices_protocol=enable_choices
    )

    # 仅在发送副本的最后一条 user 末尾附加动态召回与轻量选项提示（绝不污染历史与 KV 前缀！）
    if clean_active and clean_active[-1]["role"] == "user":
        tail_notes = []
        dyn_recall = (prompt_summary.get("dynamic_recall_text") or "").strip()
        if dyn_recall:
            tail_notes.append(dyn_recall)
        if enable_choices:
            tail_notes.append(CHOICES_PROTOCOL_BLOCK)
        if tail_notes:
            clean_active[-1] = {
                "role": "user",
                "content": clean_active[-1]["content"].rstrip() + "\n\n" + "\n\n".join(tail_notes),
            }

    out = []
    if system_text:
        out.append({"role": "system", "content": system_text})
    if preamble_text:
        out.append({
            "role": "user",
            "content": preamble_text + "\n\n请牢记以上设定、世界书与记忆书档案，直接用于后续正文创作，不要复述本段。",
        })
        out.append({
            "role": "assistant",
            "content": "明白，我将严格遵循所有设定、世界书与人物姓名，无缝承接前情继续写正文。",
        })
    out.extend(clean_active)
    return out, prompt_summary


def call_backend_once(be, messages, temperature=0.2, max_tokens=1600):
    payload = {
        "model": be["model"],
        "messages": messages,
        "stream": False,
        "temperature": temperature,
        "min_p": 0.05,
        "top_p": 0.9,
        "repeat_penalty": 1.0,
        "dry_multiplier": 0.0,
        "xtc_probability": 0.0,
        "max_tokens": max_tokens,
        "cache_prompt": False,
        "chat_template_kwargs": {"enable_thinking": False},
    }
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    conn = http.client.HTTPConnection(be["host"], be["port"], timeout=600)
    try:
        conn.request("POST", "/v1/chat/completions", body=raw,
                     headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        body = resp.read().decode("utf-8", "replace")
        if resp.status != 200:
            raise RuntimeError(f"后端返回 HTTP {resp.status}: {body[:200]}")
        data = json.loads(body)
        text = (data.get("choices", [{}])[0].get("message", {}).get("content") or "").strip()
        text = re.sub(r"<think>[\s\S]*?</think>\s*", "", text).strip()
        return text, data.get("usage") or {}, data.get("timings") or {}
    finally:
        try:
            conn.close()
        except Exception:
            pass


class CompactionCancelled(RuntimeError):
    pass


class CompactCancelToken:
    def __init__(self):
        self.event = threading.Event()
        self._lock = threading.Lock()
        self._conn = None

    def is_cancelled(self):
        return self.event.is_set()

    def set_conn(self, conn):
        with self._lock:
            self._conn = conn
            cancelled = self.event.is_set()
        if cancelled and conn is not None:
            self._close_conn(conn)

    def _close_conn(self, conn):
        try:
            if getattr(conn, "sock", None):
                conn.sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            conn.close()
        except Exception:
            pass

    def cancel(self):
        self.event.set()
        with self._lock:
            conn = self._conn
            self._conn = None
        if conn is not None:
            self._close_conn(conn)


def call_backend_stream(be, messages, temperature=0.2, max_tokens=720, on_chunk=None, cancel_token=None):
    """流式调用 llama-server 执行内部归纳任务：强制关思考链、支持实时进度回报与秒级取消。"""
    if cancel_token and cancel_token.is_cancelled():
        raise CompactionCancelled("已取消压缩")
    payload = {
        "model": be["model"],
        "messages": messages,
        "stream": True,
        "temperature": temperature,
        "min_p": 0.05,
        "top_p": 0.9,
        "repeat_penalty": 1.0,
        "dry_multiplier": 0.0,
        "xtc_probability": 0.0,
        "max_tokens": max_tokens,
        "cache_prompt": False,
        "chat_template_kwargs": {"enable_thinking": False},
    }
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    conn = http.client.HTTPConnection(be["host"], be["port"], timeout=600)
    if cancel_token:
        cancel_token.set_conn(conn)
    parts = []
    total_chars = 0
    usage = {}
    timings = {}
    try:
        conn.request("POST", "/v1/chat/completions", body=raw,
                     headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        if resp.status != 200:
            body = resp.read().decode("utf-8", "replace")
            raise RuntimeError(f"后端返回 HTTP {resp.status}: {body[:200]}")

        buf = b""
        done_seen = False
        while True:
            if cancel_token and cancel_token.is_cancelled():
                raise CompactionCancelled("已取消压缩")
            chunk = resp.read1(2048)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                raw_line, buf = buf.split(b"\n", 1)
                line = raw_line.decode("utf-8", "replace").strip()
                if not line or not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if data_str == "[DONE]":
                    done_seen = True
                    break
                try:
                    j = json.loads(data_str)
                except Exception:
                    continue
                if j.get("usage"):
                    usage = j["usage"]
                if j.get("timings"):
                    timings = j["timings"]
                choices = j.get("choices") or []
                if choices and isinstance(choices[0], dict):
                    delta = choices[0].get("delta") or {}
                    piece = delta.get("content") or ""
                    if piece:
                        parts.append(piece)
                        total_chars += len(piece)
                        if on_chunk:
                            on_chunk(piece, total_chars)
            if done_seen:
                break
        if cancel_token and cancel_token.is_cancelled():
            raise CompactionCancelled("已取消压缩")
        text = "".join(parts).strip()
        text = re.sub(r"<think>[\s\S]*?</think>\s*", "", text).strip()
        return text, usage, timings
    except CompactionCancelled:
        raise
    except Exception:
        if cancel_token and cancel_token.is_cancelled():
            raise CompactionCancelled("已取消压缩")
        raise
    finally:
        if cancel_token:
            cancel_token.set_conn(None)
        try:
            conn.close()
        except Exception:
            pass


# ---------------- 逐轮一句话记忆书提炼 ----------------
def record_chronicle_entries(studio, thread, upto_limit=None, progress_cb=None, cancel_token=None):
    """将尚未收录的问答回合，每轮压缩成一句话，永久追加进 thread['chronicle']。"""
    key = active_key()
    if not key:
        raise RuntimeError("当前没有模型在运行，请先在右上角启动一个模型")
    be = BACKENDS[key]

    t = normalize_thread(thread)
    zone = find_zone(studio, t["zone_id"])
    pairs = find_unrecorded_pairs(t, upto_limit=upto_limit)
    if not pairs:
        return t, {"added": 0, "total": len(t["chronicle"])}

    glossary = effective_glossary(zone, t)
    next_round = max([c["round_idx"] for c in t["chronicle"]], default=0) + 1
    shield = NameShield(
        glossary=glossary,
        corrections=t.get("corrections"),
        enabled=t["settings"].get("auto_fix_names", True),
    )

    # 按模型上下文动态决定批大小：32K 核显模型一次吃 8 轮/9500 字，避免多次冷 prefill
    ctx_limit = int(be.get("ctx") or 8192)
    max_rounds_per_batch = 8 if ctx_limit >= 16384 else 4
    max_chars_per_batch = 9500 if ctx_limit >= 16384 else 3600

    added_items = []
    batches = []
    cur_b = []
    cur_len = 0
    for offset, pair in enumerate(pairs):
        rnum = next_round + offset
        u_txt = pair[2].strip()[:500]
        a_txt = pair[3].strip()[:1400]
        piece_len = len(u_txt) + len(a_txt)
        if cur_b and (len(cur_b) >= max_rounds_per_batch or cur_len + piece_len > max_chars_per_batch):
            batches.append(cur_b)
            cur_b = [(rnum, pair)]
            cur_len = piece_len
        else:
            cur_b.append((rnum, pair))
            cur_len += piece_len
    if cur_b:
        batches.append(cur_b)

    total_batches = len(batches)
    for b_idx, batch in enumerate(batches, 1):
        if cancel_token and cancel_token.is_cancelled():
            raise CompactionCancelled("已取消压缩")
        if progress_cb:
            progress_cb(
                "chronicle",
                f"步骤 1/2：补录 {len(pairs)} 轮一句话记忆书（第 {b_idx}/{total_batches} 批）…",
                0,
            )
        parts = []
        if glossary:
            parts.append("【锁定人物名表（必须逐字精准一致）】\n" + "、".join(glossary))
        for rnum, (_s, _e, u_txt, a_txt) in batch:
            parts.append(f"=== 第 {rnum} 轮 ===\n【作者指令】{u_txt.strip()[:500]}\n【小说正文】{a_txt.strip()[:1400]}")
        parts.append("请严格按每轮一行输出：R<轮号> | <2~6字小标题> | <关键词1,关键词2,关键词3> | <35~75字一句话核心纪要>")

        comp_msgs = [
            {"role": "system", "content": CHRONICLE_SYSTEM_PROMPT},
            {"role": "user", "content": "\n\n".join(parts)},
        ]
        batch_max_tok = min(960, 125 * len(batch) + 120)
        last_emit = [0.0]

        def _on_c(_piece, ch_cnt):
            if progress_cb:
                now_ts = time.time()
                if now_ts - last_emit[0] >= 0.25:
                    last_emit[0] = now_ts
                    progress_cb(
                        "chronicle",
                        f"步骤 1/2：补录记忆书（第 {b_idx}/{total_batches} 批 · 已生成 {ch_cnt} 字）…",
                        ch_cnt,
                    )

        raw_out, _u, _tm = call_backend_stream(
            be, comp_msgs, temperature=0.15, max_tokens=batch_max_tok,
            on_chunk=_on_c, cancel_token=cancel_token,
        )
        raw_out = shield.feed(raw_out) + shield.flush()

        parsed_by_r = {}
        for ln in raw_out.splitlines():
            ln = ln.strip()
            if not ln or "|" not in ln:
                continue
            cols = [c.strip() for c in ln.split("|")]
            if len(cols) < 4:
                continue
            m_r = re.search(r"(\d+)", cols[0])
            if not m_r:
                continue
            rno = int(m_r.group(1))
            tag = cols[1][:10] or "剧情推进"
            keys = dedup_str_list(re.split(r"[,，、;\s]+", cols[2]))[:6]
            summary = " | ".join(cols[3:]).strip()
            if summary:
                parsed_by_r[rno] = (tag, keys, summary)

        for rnum, (s_idx, e_idx, u_txt, a_txt) in batch:
            if rnum in parsed_by_r:
                tag, keys, summary = parsed_by_r[rnum]
            else:
                tag = (u_txt.strip()[:6] or "剧情记录")
                keys = [re.split(r"[（(\s]", g, 1)[0] for g in glossary if re.split(r"[（(\s]", g, 1)[0] in a_txt][:4]
                summary = re.sub(r"\s+", "", a_txt)[:65] + ("…" if len(a_txt) > 65 else "")
            item = normalize_chronicle_item({
                "id": "ch_" + uuid.uuid4().hex[:8],
                "round_idx": rnum,
                "msg_range": [s_idx, e_idx],
                "tag": tag,
                "keys": keys,
                "summary": summary,
                "created": time.time(),
            }, rnum)
            t["chronicle"].append(item)
            added_items.append(item)

    t["updated"] = time.time()
    return t, {"added": len(added_items), "total": len(t["chronicle"]), "items": added_items}


# ---------------- 单独按需生成 A/B/C 剧情选项 ----------------
def generate_standalone_choices(studio, thread):
    key = active_key()
    if not key:
        raise RuntimeError("当前没有模型在运行，请先在右上角启动一个模型")
    be = BACKENDS[key]

    t = normalize_thread(thread)
    zone = find_zone(studio, t["zone_id"])
    msgs = t["messages"]
    if not msgs:
        raise RuntimeError("当前会话还没有正文，请先写一段再推演选项")

    glossary = effective_glossary(zone, t)
    recent_tail = "\n\n".join(
        (("【作者】" if m.get("role") == "user" else "【正文】") + (m.get("content") or "")[-1200:])
        for m in msgs[-3:]
    )
    user_parts = []
    if glossary:
        user_parts.append("【锁定人物名】" + "、".join(glossary))
    if t.get("memory"):
        user_parts.append("【前情现状摘录】" + t["memory"][:500])
    user_parts.append("【最新剧情进展】\n" + recent_tail)
    user_parts.append("请紧贴结尾瞬间，按约定格式给出 A【激进】、B【适中】、C【退缩】三个下一步剧情选项：")

    raw_out, _u, _tm = call_backend_once(
        be,
        [
            {"role": "system", "content": STANDALONE_CHOICES_SYSTEM},
            {"role": "user", "content": "\n\n".join(user_parts)},
        ],
        temperature=0.75,
        max_tokens=320,
    )
    shield = NameShield(glossary=glossary, corrections=t.get("corrections"), enabled=t["settings"].get("auto_fix_names", True))
    raw_out = shield.feed(raw_out) + shield.flush()
    choices = parse_choices_block(raw_out)
    if not choices:
        raise RuntimeError("未能解析出有效的 A/B/C 选项，请重试")
    t["last_choices"] = choices
    t["updated"] = time.time()
    return t, choices


def _collect_archive_chronicles_and_gaps(thread, cur_upto, target_upto):
    """提取待归档区间 [cur_upto, target_upto) 对应的记忆书条目、未覆盖段落兜底摘录与末尾断点原文。"""
    msgs = thread.get("messages") or []
    chron_items = []
    covered_indices = set()
    for c in (thread.get("chronicle") or []):
        mr = c.get("msg_range")
        if isinstance(mr, list) and len(mr) == 2:
            s_i, e_i = int(mr[0]), int(mr[1])
            if e_i >= cur_upto and s_i < target_upto:
                chron_items.append(c)
                for k in range(max(cur_upto, s_i), min(target_upto, e_i + 1)):
                    covered_indices.add(k)
    chron_items.sort(key=lambda c: int(c.get("round_idx") or 0))

    chron_lines = [
        f"第{c['round_idx']}轮[{c['tag']}]：{c['summary']}"
        for c in chron_items
    ]

    # 若某些段落因手工删除记忆书而未被覆盖，补充简短原文摘录确保不丢剧情
    gap_lines = []
    for idx in range(cur_upto, target_upto):
        if idx in covered_indices:
            continue
        m = msgs[idx]
        role_label = "【作者】" if m.get("role") == "user" else "【正文】"
        body = (m.get("content") or "").strip()
        if body:
            gap_lines.append(f"第{idx + 1}段 {role_label}{body[:450]}")

    # 仅摘取归档最末尾 1 轮原文（<= 1200 字），用来精准锚定【断点衔接】画面与台词
    tail_start = max(cur_upto, target_upto - 2)
    tail_parts = []
    for idx in range(tail_start, target_upto):
        m = msgs[idx]
        body = (m.get("content") or "").strip()
        if not body:
            continue
        if m.get("role") == "user":
            tail_parts.append(f"第{idx + 1}段【作者指令】\n{body[:320]}")
        else:
            snippet = body[-950:] if len(body) > 950 else body
            prefix = "…（前略）\n" if len(body) > 950 else ""
            tail_parts.append(f"第{idx + 1}段【小说正文结尾】\n{prefix}{snippet}")

    return chron_lines, gap_lines, "\n\n".join(tail_parts)


def has_running_generation_job():
    with JOB_LOCK:
        return any(j.status == "running" for j in JOBS.values())


# ---------------- 记忆书驱动的金字塔单趟压缩（彻底告别多批重读全量原文） ----------------
def compact_thread_memory(studio, thread, keep_recent=None, target_upto=None,
                          mode=None, progress_cb=None, cancel_token=None):
    key = active_key()
    if not key:
        raise RuntimeError("当前没有模型在运行，请先在右上角启动一个模型")
    if has_running_generation_job():
        raise RuntimeError("当前有正文正在生成，请等生成结束后再执行压缩")
    be = BACKENDS[key]

    t = normalize_thread(thread)
    zone = find_zone(studio, t["zone_id"])
    msgs = t["messages"]
    cur_upto = t["memory_upto"]
    if keep_recent is None:
        raw_kr = t["settings"].get("keep_recent")
        keep_recent = 2 if raw_kr is None else max(0, int(raw_kr))
    else:
        keep_recent = max(0, int(keep_recent))

    if target_upto is None:
        target_upto = max(cur_upto, len(msgs) - keep_recent)
    else:
        target_upto = max(cur_upto, min(int(target_upto), len(msgs)))

    if target_upto <= cur_upto:
        return t, {
            "compacted": 0, "batches": 0, "chronicle_added": 0,
            "chronicle_reused": 0, "mode": mode or t["settings"].get("compact_mode", "snapshot"),
            "elapsed_s": 0.0, "note": "当前暂无需要压缩的早期段落",
        }

    eff_mode = mode if mode in ("snapshot", "chronicle_only") else t["settings"].get("compact_mode", "snapshot")
    t0 = time.time()
    before_active_chars = sum(len(m.get("content") or "") for m in msgs[cur_upto:])

    # 第 1 步：补齐尚未记入「一句话记忆书」的回合（若已由每轮自动记录或补录过，直接 0 耗时跳过！）
    unrecorded = find_unrecorded_pairs(t, upto_limit=target_upto)
    if unrecorded:
        t, chron_info = record_chronicle_entries(
            studio, t, upto_limit=target_upto, progress_cb=progress_cb, cancel_token=cancel_token
        )
    else:
        chron_info = {"added": 0, "total": len(t["chronicle"])}
        if progress_cb:
            progress_cb("chronicle", "步骤 1/2：待归档回合均已在记忆书中，直接跳过提炼", 0)

    chron_lines, gap_lines, tail_excerpt = _collect_archive_chronicles_and_gaps(t, cur_upto, target_upto)
    chronicle_reused = max(0, len(chron_lines) - chron_info["added"])

    # 模式 A：仅记忆书极速归档（零快照模型推理；已入书轮次 0 秒完成）
    if eff_mode == "chronicle_only" and (t["chronicle"] or t["memory"].strip()):
        t["memory_upto"] = target_upto
        t["memory_updated"] = time.time()
        t["updated"] = time.time()
        after_active_chars = sum(len(m.get("content") or "") for m in msgs[target_upto:])
        return t, {
            "mode": "chronicle_only",
            "compacted": target_upto - cur_upto,
            "batches": 0,
            "chronicle_added": chron_info["added"],
            "chronicle_reused": chronicle_reused,
            "chronicle_total": chron_info["total"],
            "memory_chars": len(t["memory"]),
            "before_active_chars": before_active_chars,
            "after_active_chars": after_active_chars,
            "prompt_ms": 0,
            "elapsed_s": round(time.time() - t0, 1),
        }

    # 模式 B（推荐默认）：金字塔单趟归并精简三维护航现状卡（直接复用记忆书 + 仅末尾 1 轮断点原文）
    glossary = effective_glossary(zone, t)
    z_prompt = (zone.get("prompt") or "").strip()
    ctx_limit = int(be.get("ctx") or 8192)
    max_digest_chars = 14000 if ctx_limit >= 16384 else 4200

    # 将记忆书纪要与兜底摘录按单趟上限分组（32K 下最多可单趟合并 150+ 轮，恒定 1 次调用！）
    digest_items = list(chron_lines) + list(gap_lines)
    digest_batches = []
    cur_b = []
    cur_len = 0
    for line in digest_items:
        if cur_b and cur_len + len(line) + 1 > max_digest_chars:
            digest_batches.append("\n".join(cur_b))
            cur_b = [line]
            cur_len = len(line)
        else:
            cur_b.append(line)
            cur_len += len(line) + 1
    if cur_b:
        digest_batches.append("\n".join(cur_b))
    if not digest_batches:
        digest_batches = ["（本批无新增记忆书条目，请以末尾原文为准更新断点）"]

    running_memory = t["memory"].strip()
    total_prompt_ms = 0.0
    total_predicted = 0
    last_tok_s = 0.0
    total_batches = len(digest_batches)

    for b_idx, batch_digest in enumerate(digest_batches, 1):
        if cancel_token and cancel_token.is_cancelled():
            raise CompactionCancelled("已取消压缩")
        is_last = (b_idx == total_batches)
        if progress_cb:
            step_lbl = (
                f"步骤 2/2：基于 {len(chron_lines)} 条记忆书单趟合成现状快照…"
                if total_batches == 1
                else f"步骤 2/2：合成现状快照（第 {b_idx}/{total_batches} 批）…"
            )
            progress_cb("snapshot", step_lbl, 0)

        user_parts = []
        if z_prompt:
            user_parts.append(f"【作品背景参考（分区：{zone['name']}）】\n{z_prompt[:450]}")
        if glossary:
            user_parts.append("【锁定人物名表（必须逐字精准一致）】\n" + "、".join(glossary))
        if running_memory:
            user_parts.append("【已有现状快照】\n" + running_memory)
        else:
            user_parts.append("【已有现状快照】\n（无，这是首次归档）")
        user_parts.append("【本次归档各轮记忆书纪要】\n" + batch_digest)
        if is_last and tail_excerpt:
            user_parts.append("【归档末尾原文截选（仅用于精准锁定断点衔接画面与最新状态）】\n" + tail_excerpt)
        user_parts.append("请直接输出合并更新后的精简现状快照（严格 260～460 字，按【人物现状】【设定与未解伏笔】【断点衔接】三节，严禁重复时间线或续写）：")

        comp_msgs = [
            {"role": "system", "content": NOVEL_COMPACT_SYSTEM_PROMPT},
            {"role": "user", "content": "\n\n".join(user_parts)},
        ]
        last_emit = [0.0]

        def _on_s(_piece, ch_cnt):
            if progress_cb:
                now_ts = time.time()
                if now_ts - last_emit[0] >= 0.25:
                    last_emit[0] = now_ts
                    progress_cb(
                        "snapshot",
                        f"步骤 2/2：正在单趟合成精简现状快照（已生成 {ch_cnt} 字）…",
                        ch_cnt,
                    )

        summary, _usage, timings = call_backend_stream(
            be, comp_msgs, temperature=0.18, max_tokens=720,
            on_chunk=_on_s, cancel_token=cancel_token,
        )
        if not summary:
            raise RuntimeError(f"第 {b_idx} 批现状快照返回空内容")
        shield = NameShield(
            glossary=glossary,
            corrections=t.get("corrections"),
            enabled=t["settings"].get("auto_fix_names", True),
        )
        summary = shield.feed(summary) + shield.flush()
        running_memory = summary.strip()
        total_prompt_ms += float(timings.get("prompt_ms") or 0)
        total_predicted += int(timings.get("predicted_n") or 0)
        if timings.get("predicted_per_second"):
            last_tok_s = float(timings.get("predicted_per_second") or 0)

    t["memory"] = running_memory
    t["memory_upto"] = target_upto
    t["memory_updated"] = time.time()
    t["updated"] = time.time()
    after_active_chars = sum(len(m.get("content") or "") for m in msgs[target_upto:])
    return t, {
        "mode": "snapshot",
        "compacted": target_upto - cur_upto,
        "batches": total_batches,
        "chronicle_added": chron_info["added"],
        "chronicle_reused": chronicle_reused,
        "chronicle_total": chron_info["total"],
        "memory_chars": len(running_memory),
        "before_active_chars": before_active_chars,
        "after_active_chars": after_active_chars,
        "prompt_ms": round(total_prompt_ms),
        "predicted_n": total_predicted,
        "tok_per_s": round(last_tok_s, 1),
        "elapsed_s": round(time.time() - t0, 1),
    }


def extract_sampler_params(settings):
    profile_name = settings.get("anti_repeat") or "balanced"
    prof = copy.deepcopy(SAMPLER_PROFILES.get(profile_name, SAMPLER_PROFILES["balanced"]))
    try:
        temp = float(settings.get("temperature", 0.68))
        temp = max(0.1, min(1.5, temp))
    except Exception:
        temp = 0.68
    try:
        max_tok = int(settings.get("max_tokens", 4096))
        max_tok = max(256, min(16384, max_tok))
    except Exception:
        max_tok = 4096
    prof["temperature"] = temp
    prof["max_tokens"] = max_tok
    short_think = bool(settings.get("short_thinking", False))
    prof["chat_template_kwargs"] = {"enable_thinking": short_think}
    return prof


# ---------------- 服务端独立后台生成任务引擎（小退续跑落盘 / 大退立刻强停） ----------------
JOB_LOCK = threading.Lock()
JOBS = {}  # thread_id -> GenerationJob


_CLEAN_END_CHARS = set("。！？….”\"』」）】.!?:：～~—─*`>）)")


def is_abrupt_cutoff(text: str) -> bool:
    """判断模型是否在句中/词中异常吐出 EOS（如“然而，随着年”“他们既是青梅竹”）。"""
    s = (text or "").rstrip()
    if len(s) < 12:
        return False
    if CHOICES_END_TAG in s:
        return False
    last = s[-1]
    if last in _CLEAN_END_CHARS:
        return False
    # 以逗号、顿号、分号或半截汉字/字母结尾视为非正常断句
    return True


class GenerationJob:
    def __init__(self, thread_id, be, payload, glossary, corrections, auto_fix_names,
                 enable_choices, meta, persist_to_disk=True):
        self.id = uuid.uuid4().hex[:10]
        self.thread_id = thread_id
        self.be = be
        self.payload = payload
        self.glossary = glossary
        self.corrections = corrections
        self.auto_fix_names = auto_fix_names
        self.enable_choices = enable_choices
        self.meta = meta
        self.persist_to_disk = persist_to_disk

        self.status = "running"   # running | done | aborted | error
        self.text = ""
        self.raw_content = ""
        self.raw_reasoning = ""
        self.choices_loading = False
        self.choices = []
        self.fixes = []
        self.timings = None
        self.error = ""
        self.saved = False
        self.abort_flag = False
        self.conn = None
        self.cond = threading.Condition()
        self.started_at = time.time()
        self.finished_at = 0.0

    def snapshot(self):
        with self.cond:
            return {
                "job_id": self.id,
                "thread_id": self.thread_id,
                "status": self.status,
                "chars": len(self.text),
                "saved": self.saved,
                "error": self.error,
                "started_at": self.started_at,
                "finished_at": self.finished_at,
            }

    def abort(self):
        conn_to_close = None
        with self.cond:
            if self.status != "running":
                return False
            self.abort_flag = True
            conn_to_close = self.conn
            self.cond.notify_all()
        if conn_to_close is not None:
            try:
                if getattr(conn_to_close, "sock", None):
                    conn_to_close.sock.shutdown(socket.SHUT_RDWR)
            except Exception:
                pass
            try:
                conn_to_close.close()
            except Exception:
                pass
        return True

    def _append_prose(self, piece):
        if not piece:
            return
        with self.cond:
            self.text += piece
            self.cond.notify_all()

    def _persist_result(self, final_status):
        if not self.persist_to_disk or not self.thread_id:
            return
        content = self.text.strip()
        # 若被大退/停止打断且一字未出，不写空消息污染记录；若已写出部分字或正常完成则自动落盘
        if final_status == "aborted" and not content:
            return
        if final_status == "error" and not content:
            content = f"[生成异常：{self.error}]"
        elif not content:
            content = "（空回复）"
        with LOCK:
            studio = load_studio()
            valid_z = {z["id"] for z in studio["zones"]}
            valid_m = {m["id"] for m in studio["modules"]}
            data = load(studio)
            for idx, t in enumerate(data):
                if t["id"] == self.thread_id:
                    msg_obj = {"role": "assistant", "content": content}
                    # 保留模型原始逐字节正文与短思考草稿（供下一轮精准对齐 KV/DeltaNet 缓存，前端不展示）
                    if self.raw_content and self.raw_content.strip() == content and not self.fixes:
                        msg_obj["_raw_content"] = self.raw_content
                    if self.raw_reasoning:
                        msg_obj["_raw_reasoning"] = self.raw_reasoning
                    t["messages"].append(msg_obj)
                    if self.choices:
                        t["last_choices"] = self.choices
                    t["updated"] = time.time()
                    data[idx] = normalize_thread(t, valid_z, valid_m)
                    save(data)
                    self.saved = True
                    break

    def run(self):
        shield = NameShield(glossary=self.glossary, corrections=self.corrections, enabled=self.auto_fix_names)
        splitter = ChoiceStreamSplitter(enabled=self.enable_choices)
        # 切换章节/切换应用前，通过统一槽位协调器自动挂起旧现场并秒级装回本章节 NVMe KV 快照
        if kv_mgr is not None and self.thread_id and int(self.be.get("port") or 0) == 8082:
            try:
                swap = kv_mgr.ensure_slot_for(f"writer:{self.thread_id}", host=self.be["host"], port=self.be["port"])
                with self.cond:
                    self.meta["kv_swap"] = swap
            except Exception:
                pass
        conn = None
        try:
            max_stitches = 2
            stitch_count = 0
            cur_payload = dict(self.payload)
            orig_max_tokens = int(cur_payload.get("max_tokens") or 4096)
            use_completion_endpoint = False

            while True:
                if self.abort_flag:
                    break
                endpoint = "/completion" if use_completion_endpoint else "/v1/chat/completions"
                raw = json.dumps(cur_payload, ensure_ascii=False).encode("utf-8")
                conn = http.client.HTTPConnection(self.be["host"], self.be["port"], timeout=3600)
                with self.cond:
                    self.conn = conn
                    if self.abort_flag:
                        raise RuntimeError("__ABORTED__")
                conn.request("POST", endpoint, body=raw,
                             headers={"Content-Type": "application/json"})
                resp = conn.getresponse()
                if resp.status != 200:
                    err_body = resp.read().decode("utf-8", "replace")
                    if use_completion_endpoint:
                        # 续接失败时保留已生成的正文，不破坏整轮结果
                        break
                    raise RuntimeError(f"后端返回 {resp.status}: {err_body[:240]}")

                buf = b""
                done_seen = False
                last_finish_reason = None
                pass_start_len = len(self.raw_content)

                while True:
                    if self.abort_flag:
                        break
                    chunk = resp.read1(4096)
                    if not chunk:
                        break
                    buf += chunk
                    while b"\n" in buf:
                        raw_line, buf = buf.split(b"\n", 1)
                        line = raw_line.decode("utf-8", "replace").strip()
                        if not line or not line.startswith("data:"):
                            continue
                        data_str = line[5:].strip()
                        if data_str == "[DONE]":
                            done_seen = True
                            break
                        try:
                            j = json.loads(data_str)
                        except Exception:
                            continue
                        if j.get("timings"):
                            with self.cond:
                                if not use_completion_endpoint or not self.timings:
                                    self.timings = dict(j["timings"])
                                else:
                                    t_new = j["timings"]
                                    merged = dict(self.timings)
                                    p_n = int(merged.get("predicted_n") or 0) + int(t_new.get("predicted_n") or 0)
                                    p_ms = float(merged.get("predicted_ms") or 0.0) + float(t_new.get("predicted_ms") or 0.0)
                                    merged["predicted_n"] = p_n
                                    merged["predicted_ms"] = p_ms
                                    if p_ms > 0:
                                        merged["predicted_per_second"] = p_n / (p_ms / 1000.0)
                                    self.timings = merged
                        if use_completion_endpoint:
                            content = j.get("content") or ""
                            if content:
                                self.raw_content += content
                                filtered = shield.feed(content)
                                if filtered:
                                    prose = splitter.feed(filtered)
                                    self._append_prose(prose)
                                    if splitter.just_entered:
                                        with self.cond:
                                            self.choices_loading = True
                                            self.cond.notify_all()
                            if j.get("stop"):
                                st_type = str(j.get("stop_type") or "")
                                last_finish_reason = "length" if st_type == "limit" else "stop"
                                done_seen = True
                                break
                        else:
                            choices = j.get("choices") or []
                            if choices and isinstance(choices[0], dict):
                                delta = choices[0].get("delta") or {}
                                r_chunk = delta.get("reasoning_content")
                                if r_chunk:
                                    self.raw_reasoning += r_chunk
                                content = delta.get("content")
                                fr = choices[0].get("finish_reason")
                                if fr:
                                    last_finish_reason = fr
                                if content:
                                    self.raw_content += content
                                    filtered = shield.feed(content)
                                    if filtered:
                                        prose = splitter.feed(filtered)
                                        self._append_prose(prose)
                                        if splitter.just_entered:
                                            with self.cond:
                                                self.choices_loading = True
                                                self.cond.notify_all()
                    if done_seen:
                        break

                try:
                    conn.close()
                except Exception:
                    pass
                conn = None

                # 若模型在句中/词中异常吐出 EOS（非 length 上限、非用户中止），
                # 通过 llama-server 原生 /apply-template + /completion 利用 100% KV 缓存无缝原位续接（~150ms、零复读）
                grew = len(self.raw_content) - pass_start_len
                if (
                    not self.abort_flag
                    and last_finish_reason == "stop"
                    and grew >= 6
                    and stitch_count < max_stitches
                    and is_abrupt_cutoff(self.raw_content)
                ):
                    base_msgs = list(self.payload.get("messages") or [])
                    asst_prefill = {"role": "assistant", "content": self.raw_content}
                    if self.raw_reasoning:
                        asst_prefill["reasoning_content"] = self.raw_reasoning.strip("\n")
                    ctk = dict(self.payload.get("chat_template_kwargs") or {})
                    ctk["continue_final_message"] = True
                    tpl_prompt = None
                    try:
                        tconn = http.client.HTTPConnection(self.be["host"], self.be["port"], timeout=15)
                        tbody = json.dumps({
                            "messages": base_msgs + [asst_prefill],
                            "add_generation_prompt": False,
                            "chat_template_kwargs": ctk,
                        }, ensure_ascii=False).encode("utf-8")
                        tconn.request("POST", "/apply-template", body=tbody,
                                      headers={"Content-Type": "application/json"})
                        tresp = tconn.getresponse()
                        if tresp.status == 200:
                            tdata = json.loads(tresp.read().decode("utf-8", "replace"))
                            tpl_prompt = tdata.get("prompt")
                        tconn.close()
                    except Exception:
                        tpl_prompt = None

                    if not tpl_prompt:
                        break

                    stitch_count += 1
                    with self.cond:
                        self.meta["auto_stitches"] = stitch_count
                    est_used = max(64, int(len(self.raw_content) * 0.72))
                    rem_max = max(256, orig_max_tokens - est_used)
                    comp_payload = {
                        "prompt": tpl_prompt,
                        "n_predict": rem_max,
                        "stream": True,
                        "cache_prompt": bool(self.payload.get("cache_prompt", True)),
                        "stop": ["<|im_end|>", "<|endoftext|>"],
                        "min_p": max(float(self.payload.get("min_p") or 0.06), 0.08),
                    }
                    for k in (
                        "temperature", "top_p", "top_k",
                        "repeat_penalty", "repeat_last_n", "presence_penalty",
                        "dry_multiplier", "dry_base", "dry_allowed_length",
                        "dry_penalty_last_n", "dry_sequence_breakers",
                    ):
                        if k in self.payload:
                            comp_payload[k] = self.payload[k]
                    cur_payload = comp_payload
                    use_completion_endpoint = True
                    continue
                break

            if not self.abort_flag:
                rem_s = shield.flush()
                if rem_s:
                    self._append_prose(splitter.feed(rem_s))
                    if splitter.just_entered:
                        with self.cond:
                            self.choices_loading = True
                            self.cond.notify_all()
                self._append_prose(splitter.flush())

            parsed_ch = splitter.parsed_choices() if self.enable_choices else []
            fixes = [{"wrong": w, "right": r} for w, r in shield.fixes]
            final_status = "aborted" if self.abort_flag else "done"
            with self.cond:
                self.choices = parsed_ch
                self.fixes = fixes
            # 先完成落盘，再切换 status 并通知监听者，杜绝前端读到旧数据或双写竞态
            self._persist_result(final_status)
            with self.cond:
                self.status = final_status
                self.finished_at = time.time()
                self.cond.notify_all()
            # 正常完成后异步静默保存本章节最新 KV 快照到 NVMe，切去别的章节或 QQ 时 1 秒秒回
            if final_status == "done" and kv_mgr is not None and self.thread_id and int(self.be.get("port") or 0) == 8082:
                kv_mgr.save_current_slot_async(f"writer:{self.thread_id}", host=self.be["host"], port=self.be["port"])
        except Exception as exc:
            final_status = "aborted" if (self.abort_flag or str(exc) == "__ABORTED__") else "error"
            with self.cond:
                if final_status == "error":
                    self.error = str(exc)
            self._persist_result(final_status)
            with self.cond:
                self.status = final_status
                self.finished_at = time.time()
                self.cond.notify_all()
            # 正常完成后异步静默保存本章节最新 KV 快照到 NVMe，切去别的章节或 QQ 时 1 秒秒回
            if final_status == "done" and kv_mgr is not None and self.thread_id and int(self.be.get("port") or 0) == 8082:
                kv_mgr.save_current_slot_async(f"writer:{self.thread_id}", host=self.be["host"], port=self.be["port"])
        finally:
            try:
                if conn is not None:
                    conn.close()
            except Exception:
                pass
            with self.cond:
                self.conn = None
                self.cond.notify_all()


def start_generation_job(**kwargs):
    tid = kwargs["thread_id"]
    with JOB_LOCK:
        old = JOBS.get(tid)
        if old and old.status == "running":
            old.abort()
        job = GenerationJob(**kwargs)
        JOBS[tid] = job
    th = threading.Thread(target=job.run, daemon=True)
    th.start()
    return job


def abort_job(tid, wait_sec=0.45):
    with JOB_LOCK:
        job = JOBS.get(tid)
    if job and job.status == "running":
        ok = job.abort()
        if ok and wait_sec > 0:
            with job.cond:
                job.cond.wait_for(lambda: job.status != "running", timeout=wait_sec)
        return ok
    return False


def abort_all_jobs(wait_sec=0.5):
    with JOB_LOCK:
        running = [j for j in JOBS.values() if j.status == "running"]
    count = 0
    aborted_jobs = []
    for j in running:
        if j.abort():
            count += 1
            aborted_jobs.append(j)
    if wait_sec > 0 and aborted_jobs:
        deadline = time.time() + wait_sec
        for j in aborted_jobs:
            rem = deadline - time.time()
            if rem <= 0:
                break
            with j.cond:
                j.cond.wait_for(lambda: j.status != "running", timeout=rem)
    return count


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "SymChat/6.0"

    def log_message(self, *a):
        pass

    def _json(self, obj, code=200):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _html(self):
        raw = UI_FILE.read_bytes() if UI_FILE.exists() else "<h1>symchat_ui.html 缺失</h1>".encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def _write_sse_chunk(self, raw_bytes):
        self.wfile.write(b"%x\r\n" % len(raw_bytes) + raw_bytes + b"\r\n")
        self.wfile.flush()

    def _emit_sse_json(self, obj):
        self._write_sse_chunk(("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8"))

    # ---------- 实时监听后台生成任务（断线只退监听，绝不掐断小退后台生成！） ----------
    def _stream_job(self, job):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        sent_len = 0
        sent_choices_loading = False
        try:
            self._emit_sse_json({"symchat_meta": job.meta})
            while True:
                with job.cond:
                    chunk = job.text[sent_len:] if len(job.text) > sent_len else ""
                    sent_len += len(chunk)
                    cl_now = job.choices_loading and not sent_choices_loading
                    if cl_now:
                        sent_choices_loading = True
                    st = job.status
                    if not chunk and not cl_now and st == "running":
                        job.cond.wait(timeout=1.5)
                        chunk = job.text[sent_len:] if len(job.text) > sent_len else ""
                        sent_len += len(chunk)
                        cl_now = job.choices_loading and not sent_choices_loading
                        if cl_now:
                            sent_choices_loading = True
                        st = job.status

                if chunk:
                    self._emit_sse_json({"choices": [{"index": 0, "delta": {"content": chunk}, "finish_reason": None}]})
                if cl_now:
                    self._emit_sse_json({"symchat_choices_loading": True})

                if st != "running":
                    # 推送最后残留增量
                    with job.cond:
                        tail = job.text[sent_len:] if len(job.text) > sent_len else ""
                        sent_len += len(tail)
                        choices = list(job.choices)
                        fixes = list(job.fixes)
                        timings = job.timings
                        saved = job.saved
                        err = job.error
                    if tail:
                        self._emit_sse_json({"choices": [{"index": 0, "delta": {"content": tail}, "finish_reason": None}]})
                    if choices:
                        self._emit_sse_json({"symchat_choices": choices})
                    if fixes:
                        self._emit_sse_json({"symchat_fixes": fixes})
                    if timings:
                        self._emit_sse_json({"choices": [], "timings": timings})
                    self._emit_sse_json({
                        "symchat_job_done": {
                            "job_id": job.id,
                            "status": st,
                            "saved": saved,
                            "error": err,
                        }
                    })
                    self._write_sse_chunk(b"data: [DONE]\n\n")
                    break
                elif not chunk and not cl_now:
                    # 心跳注释帧，防止移动网络空闲掐断，同时及早感知断线
                    self._write_sse_chunk(b": ping\n\n")

            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            # 手机小退/切后台断连：仅退出本次监听，后台 job 继续跑完并自动落盘！
            pass

    # ---------- 对话流式转发（启动服务端独立后台任务） ----------
    def _chat(self):
        b = self._body()
        key = active_key()
        if not key:
            return self._json({"error": "没有模型在跑，请先在右上角启动一个模型"}, 503)
        be = BACKENDS[key]

        tid = (b.get("thread_id") or "").strip()
        with LOCK:
            studio = load_studio()
            thread = None
            if tid:
                for t in load(studio):
                    if t["id"] == tid:
                        thread = t
                        break
        if thread is None:
            thread = normalize_thread({
                "zone_id": b.get("zone_id") or "default",
                "messages": b.get("messages") or [],
                "memory": b.get("memory") or "",
                "memory_upto": b.get("memory_upto") or 0,
                "chronicle": b.get("chronicle") or [],
                "glossary": b.get("glossary") or [],
                "module_ids": b.get("module_ids") or [],
                "corrections": b.get("corrections") or {},
                "settings": b.get("settings") or {},
            })
        else:
            for k in ("zone_id", "memory", "memory_upto", "chronicle", "glossary", "module_ids", "corrections"):
                if k in b and b[k] is not None:
                    thread[k] = b[k]
            if "settings" in b and isinstance(b["settings"], dict):
                thread["settings"].update(b["settings"])
            thread = normalize_thread(thread, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})

        zone = find_zone(studio, thread["zone_id"])
        incoming_msgs = b.get("messages") if isinstance(b.get("messages"), list) else thread["messages"]
        final_messages, prompt_summary = build_chat_messages(studio, zone, thread, incoming_msgs)
        sampler = extract_sampler_params(thread["settings"])
        enable_choices = bool(thread["settings"].get("enable_choices", False))

        payload = {
            "model": be["model"],
            "messages": final_messages,
            "stream": True,
            "stream_options": {"include_usage": True},
            "cache_prompt": True,
            **sampler,
        }

        meta = {
            "model": be["name"],
            "used_memory": bool(thread["memory"].strip() and thread["memory_upto"] > 0),
            "memory_upto": thread["memory_upto"],
            "sent_messages": len(final_messages),
            "est_prompt_tokens": sum(estimate_tokens(m["content"]) + 6 for m in final_messages),
            "profile": thread["settings"].get("anti_repeat", "balanced"),
            "prompt_summary": prompt_summary,
            "server_managed": True,
        }
        job = start_generation_job(
            thread_id=tid or thread["id"],
            be=be,
            payload=payload,
            glossary=effective_glossary(zone, thread),
            corrections=thread["corrections"],
            auto_fix_names=thread["settings"].get("auto_fix_names", True),
            enable_choices=enable_choices,
            meta=meta,
            persist_to_disk=bool(tid),
        )
        meta["job_id"] = job.id
        return self._stream_job(job)

    # ---------- 切换模型（统一桥接至 主控制台 3100 端口的本地模型 三态控制接口） ----------
    def _switch(self):
        b = self._body()
        target = (b.get("target") or "").strip()
        if target not in BACKENDS and target != "off":
            return self._json({"error": "unknown target"}, 400)
        if time.time() - SWITCH_GUARD["at"] < 4:
            return self._json({"ok": True, "note": "正在切换中，请稍候"})
        SWITCH_GUARD["at"] = time.time()
        SWITCH_GUARD["target"] = target
        mode = "off" if target == "off" else "writing"
        try:
            conn = http.client.HTTPConnection("127.0.0.1", 3100, timeout=15)
            conn.request("POST", "/api/model/mode", body=json.dumps({"mode": mode}).encode("utf-8"), headers={"Content-Type": "application/json"})
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8", "replace")
            conn.close()
            if resp.status < 400:
                return self._json({"ok": True, "target": target, "mode": mode})
            return self._json({"error": f"切换失败: {raw[:160]}"}, 502)
        except Exception as exc:
            return self._json({"error": f"请在左侧「本地模型小抽屉」中控制模型开关 ({exc})"}, 500)

    def _send_file(self, fpath, dl_name, content_type="application/vnd.android.package-archive", head_only=False):
        if not fpath or not fpath.exists():
            return self._json({"error": "安装包文件不存在"}, 404)
        size = fpath.stat().st_size
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition", f'attachment; filename="{dl_name}"')
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if head_only:
            return
        try:
            with fpath.open("rb") as fh:
                while True:
                    buf = fh.read(65536)
                    if not buf:
                        break
                    self.wfile.write(buf)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def do_HEAD(self):
        p = urlparse(self.path).path
        if p == "/download/tailscale.apk":
            dl_dir = BASE_DIR / "downloads"
            apks = sorted(dl_dir.glob("tailscale-android-*.apk"), key=lambda x: x.stat().st_mtime, reverse=True)
            return self._send_file(apks[0] if apks else None, apks[0].name if apks else "tailscale.apk", head_only=True)
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---------- GET 路由 ----------
    def do_GET(self):
        p = urlparse(self.path).path
        if p in ("/", ""):
            return self._html()
        if p == "/download/tailscale.apk":
            dl_dir = BASE_DIR / "downloads"
            apks = sorted(dl_dir.glob("tailscale-android-*.apk"), key=lambda x: x.stat().st_mtime, reverse=True)
            return self._send_file(apks[0] if apks else None, apks[0].name if apks else "tailscale.apk")
        if p == "/health":
            return self._json({"status": "ok"})
        if p == "/api/models":
            return self._json({"models": model_state(), "active": active_key()})
        if p == "/api/kv/status":
            return self._json(kv_mgr.slot_summary() if kv_mgr else {"owner": "", "snapshots": []})
        if p == "/api/sync":
            qs = parse_qs(urlparse(self.path).query)
            cli_srev = int((qs.get("studio_rev") or ["0"])[0] or 0)
            cli_trev = int((qs.get("threads_rev") or ["0"])[0] or 0)
            with LOCK:
                studio = load_studio()
                s_rev = _STUDIO_REV
                t_rev = _THREADS_REV
                s_changed = cli_srev != s_rev
                t_changed = cli_trev != t_rev
                brief = None
                if t_changed:
                    data = load(studio)
                    with JOB_LOCK:
                        running_tids = {tid for tid, j in JOBS.items() if j.status == "running"}
                    brief = []
                    for t in sorted(data, key=lambda x: x.get("updated", 0), reverse=True):
                        st = thread_stats(t, studio)
                        brief.append({
                            "id": t["id"],
                            "zone_id": t["zone_id"],
                            "title": t.get("title", ""),
                            "updated": t.get("updated", 0),
                            "msg_count": st["msg_count"],
                            "total_chars": st["total_chars"],
                            "active_chars": st["active_chars"],
                            "memory_upto": st["memory_upto"],
                            "chronicle_count": st["chronicle_count"],
                            "has_memory": bool(t.get("memory", "").strip() or st["chronicle_count"]),
                            "glossary_count": len(t.get("glossary") or []),
                            "module_ids": t.get("module_ids") or [],
                            "running": t["id"] in running_tids,
                        })
                else:
                    with JOB_LOCK:
                        running_tids = {tid for tid, j in JOBS.items() if j.status == "running"}
            resp_obj = {
                "studio_rev": s_rev,
                "threads_rev": t_rev,
                "studio_changed": s_changed,
                "threads_changed": t_changed,
                "running_ids": sorted(running_tids),
                "models": model_state(),
                "active": active_key(),
            }
            if s_changed:
                resp_obj["studio"] = studio
            if t_changed:
                resp_obj["threads"] = brief
            return self._json(resp_obj)

        # GET /api/jobs/<tid>/stream -> 小退切回前台无缝续接实时流
        m_js = re.match(r"^/api/jobs/([^/]+)/stream$", p)
        if m_js:
            tid = m_js.group(1)
            with JOB_LOCK:
                job = JOBS.get(tid)
            if not job:
                return self._json({"error": "no job"}, 404)
            return self._stream_job(job)

        # GET /api/jobs/<tid> -> 查询后台生成任务状态
        m_j = re.match(r"^/api/jobs/([^/]+)$", p)
        if m_j:
            tid = m_j.group(1)
            with JOB_LOCK:
                job = JOBS.get(tid)
            if not job:
                return self._json({"status": "idle", "thread_id": tid})
            return self._json(job.snapshot())
        if p == "/api/studio":
            with LOCK:
                studio = load_studio()
            return self._json(studio)
        if p == "/api/threads":
            with LOCK:
                studio = load_studio()
                data = load(studio)
            with JOB_LOCK:
                running_tids = {tid for tid, j in JOBS.items() if j.status == "running"}
            brief = []
            for t in sorted(data, key=lambda x: x.get("updated", 0), reverse=True):
                st = thread_stats(t, studio)
                brief.append({
                    "id": t["id"],
                    "zone_id": t["zone_id"],
                    "title": t.get("title", ""),
                    "updated": t.get("updated", 0),
                    "msg_count": st["msg_count"],
                    "total_chars": st["total_chars"],
                    "active_chars": st["active_chars"],
                    "memory_upto": st["memory_upto"],
                    "chronicle_count": st["chronicle_count"],
                    "has_memory": bool(t.get("memory", "").strip() or st["chronicle_count"]),
                    "glossary_count": len(t.get("glossary") or []),
                    "module_ids": t.get("module_ids") or [],
                    "running": t["id"] in running_tids,
                })
            return self._json(brief)

        m_prev = re.match(r"^/api/threads/([^/]+)/preview_prompt$", p)
        if m_prev:
            tid = m_prev.group(1)
            with LOCK:
                studio = load_studio()
                data = load(studio)
            t = next((x for x in data if x["id"] == tid), None)
            if not t:
                return self._json({"error": "not found"}, 404)
            zone = find_zone(studio, t["zone_id"])
            sys_txt, pre_txt, summary = assemble_prompt_layers(
                studio, zone, t, incoming_messages=t["messages"],
                include_choices_protocol=bool(t["settings"].get("enable_choices", False)),
            )
            return self._json({"system_text": sys_txt, "preamble_text": pre_txt, "summary": summary})

        if p.startswith("/api/threads/"):
            tid = p.rsplit("/", 1)[-1]
            with LOCK:
                studio = load_studio()
                data = load(studio)
            for t in data:
                if t["id"] == tid:
                    res = dict(t)
                    res["stats"] = thread_stats(t, studio)
                    return self._json(res)
            return self._json({"error": "not found"}, 404)
        return self._json({"error": "not found"}, 404)

    # ---------- POST 路由 ----------
    def do_POST(self):
        p = urlparse(self.path).path
        if p == "/api/chat":
            return self._chat()
        if p == "/api/switch":
            return self._switch()
        if p == "/api/kv/preload":
            b = self._body()
            tid = str(b.get("thread_id") or "").strip()
            if kv_mgr is not None and tid and not has_running_generation_job():
                threading.Thread(
                    target=kv_mgr.ensure_slot_for,
                    args=(f"mojian:{tid}",),
                    daemon=True,
                ).start()
                return self._json({"ok": True, "queued": tid})
            return self._json({"ok": False, "busy": has_running_generation_job()})
        if p == "/api/kv/freeze":
            res = kv_mgr.freeze_active_slot() if kv_mgr else {"ok": False}
            return self._json(res)
        if p == "/api/kv/warmup":
            b = self._body()
            tid = str(b.get("thread_id") or "").strip()
            zone_id = str(b.get("zone_id") or "").strip()
            be = BACKENDS["novel"]
            if not probe(be, timeout=1.0):
                return self._json({"ok": False, "error": "本地模型未启动，请先在左下角「本地模型」抽屉点击「写作」启动模型"}, 503)
            if has_running_generation_job():
                return self._json({"ok": False, "error": "当前正在创作生成中，请稍后再预热"}, 409)
            with LOCK:
                studio = load_studio()
                data = load(studio)
            t = next((x for x in data if x["id"] == tid), None) if tid else None
            if t:
                zone = find_zone(studio, t["zone_id"])
                msgs, _ = build_chat_messages(studio, zone, t, t.get("messages") or [])
                owner = f"mojian:{t['id']}"
            else:
                zone = find_zone(studio, zone_id or "default")
                dummy = normalize_thread({"id": "warmup", "zone_id": zone["id"], "messages": []})
                msgs, _ = build_chat_messages(studio, zone, dummy, [{"role": "user", "content": "准备开始创作，请回复好。"}])
                owner = f"mojian:zone_{zone['id']}"
            t0 = time.time()
            try:
                payload = {
                    "model": be["model"],
                    "messages": msgs,
                    "stream": False,
                    "max_tokens": 1,
                    "temperature": 0.1,
                    "cache_prompt": True,
                    "chat_template_kwargs": {"enable_thinking": False},
                }
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                conn = http.client.HTTPConnection(be["host"], be["port"], timeout=300)
                conn.request("POST", "/v1/chat/completions", body=raw, headers={"Content-Type": "application/json", "Content-Length": str(len(raw))})
                resp = conn.getresponse()
                body = resp.read().decode("utf-8", "replace")
                conn.close()
                if resp.status != 200:
                    return self._json({"ok": False, "error": f"预热失败 HTTP {resp.status}: {body[:160]}"}, 502)
                parsed = json.loads(body)
                timings = parsed.get("timings") or {}
                usage = parsed.get("usage") or {}
                if kv_mgr is not None:
                    kv_mgr.save_current_slot_async(owner, host=be["host"], port=be["port"])
                return self._json({
                    "ok": True,
                    "ms": int((time.time() - t0) * 1000),
                    "prompt_tokens": usage.get("prompt_tokens") or (int(timings.get("cache_n") or 0) + int(timings.get("prompt_n") or 0)),
                    "cache_n": int(timings.get("cache_n") or 0),
                    "prompt_n": int(timings.get("prompt_n") or 0),
                })
            except Exception as exc:
                return self._json({"ok": False, "error": str(exc)}, 500)
        if p == "/api/jobs/abort_all":
            n = abort_all_jobs()
            return self._json({"ok": True, "aborted": n})
        m_ja = re.match(r"^/api/jobs/([^/]+)/abort$", p)
        if m_ja:
            ok = abort_job(m_ja.group(1))
            return self._json({"ok": True, "aborted": ok})

        if p == "/api/zones":
            b = self._body()
            now = time.time()
            with LOCK:
                studio = load_studio()
                z = normalize_zone({
                    "id": "z_" + uuid.uuid4().hex[:8],
                    "name": b.get("name") or "新作品分区",
                    "desc": b.get("desc") or "",
                    "prompt": b.get("prompt") or "",
                    "glossary": b.get("glossary") or [],
                    "module_ids": b.get("module_ids") or [],
                    "worldbook": b.get("worldbook") or [],
                    "created": now,
                    "updated": now,
                })
                studio["zones"].append(z)
                studio = save_studio(studio)
            return self._json({"zone": z, "studio": studio})

        # POST /api/zones/<zid>/worldbook -> 新建分区世界书词条
        m_wb = re.match(r"^/api/zones/([^/]+)/worldbook$", p)
        if m_wb:
            zid = m_wb.group(1)
            b = self._body()
            with LOCK:
                studio = load_studio()
                for idx, z in enumerate(studio["zones"]):
                    if z["id"] == zid:
                        entry = normalize_wb_entry(b)
                        z["worldbook"].append(entry)
                        z["updated"] = time.time()
                        studio["zones"][idx] = normalize_zone(z)
                        studio = save_studio(studio)
                        return self._json({"entry": entry, "zone": studio["zones"][idx], "studio": studio})
            return self._json({"error": "zone not found"}, 404)

        if p == "/api/modules":
            b = self._body()
            with LOCK:
                studio = load_studio()
                m = normalize_module({
                    "id": "mod_" + uuid.uuid4().hex[:8],
                    "name": b.get("name") or "新提示词模块",
                    "category": b.get("category") or "自定义",
                    "content": b.get("content") or "",
                })
                studio["modules"].append(m)
                studio = save_studio(studio)
            return self._json({"module": m, "studio": studio})

        if p == "/api/threads":
            b = self._body()
            now = time.time()
            with LOCK:
                studio = load_studio()
                valid_z = {z["id"] for z in studio["zones"]}
                valid_m = {m["id"] for m in studio["modules"]}
                t = normalize_thread({
                    "id": uuid.uuid4().hex[:12],
                    "zone_id": b.get("zone_id") or "default",
                    "title": b.get("title") or "新章节",
                    "messages": [],
                    "created": now,
                    "updated": now,
                    "glossary": b.get("glossary") or [],
                    "module_ids": b.get("module_ids") or [],
                    "settings": b.get("settings") or {},
                }, valid_z, valid_m)
                data = load(studio)
                data.append(t)
                save(data)
            res = dict(t)
            res["stats"] = thread_stats(t, studio)
            return self._json(res)

        m_fork = re.match(r"^/api/threads/([^/]+)/fork$", p)
        if m_fork:
            tid = m_fork.group(1)
            b = self._body()
            with LOCK:
                studio = load_studio()
                data = load(studio)
                src = next((x for x in data if x["id"] == tid), None)
                if not src:
                    return self._json({"error": "not found"}, 404)
                now = time.time()
                copy_msgs = bool(b.get("copy_messages", True))
                nt = copy.deepcopy(src)
                nt["id"] = uuid.uuid4().hex[:12]
                nt["title"] = (b.get("title") or (src.get("title", "章节") + " · 分支")).strip()
                nt["created"] = now
                nt["updated"] = now
                if not copy_msgs:
                    nt["messages"] = []
                    nt["memory"] = ""
                    nt["memory_upto"] = 0
                    nt["chronicle"] = []
                    nt["last_choices"] = []
                nt = normalize_thread(nt, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})
                data.append(nt)
                save(data)
            res = dict(nt)
            res["stats"] = thread_stats(nt, studio)
            return self._json(res)

        # POST /api/threads/<id>/choices -> 单独按需推演 A/B/C 选项
        m_ch = re.match(r"^/api/threads/([^/]+)/choices$", p)
        if m_ch:
            tid = m_ch.group(1)
            with LOCK:
                studio = load_studio()
                data = load(studio)
                target = next((copy.deepcopy(x) for x in data if x["id"] == tid), None)
            if not target:
                return self._json({"error": "not found"}, 404)
            try:
                updated_t, choices = generate_standalone_choices(studio, target)
            except Exception as exc:
                return self._json({"error": str(exc)}, 500)
            with LOCK:
                studio = load_studio()
                data = load(studio)
                for idx, x in enumerate(data):
                    if x["id"] == tid:
                        x["last_choices"] = choices
                        x["updated"] = time.time()
                        data[idx] = normalize_thread(x, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})
                        saved = dict(data[idx])
                        saved["stats"] = thread_stats(data[idx], studio)
                        save(data)
                        return self._json({"thread": saved, "choices": choices})
            return self._json({"error": "not found"}, 404)

        # POST /api/threads/<id>/chronicle -> 提炼未记录的问答回合到记忆书（或手动新增一条）
        m_cr = re.match(r"^/api/threads/([^/]+)/chronicle$", p)
        if m_cr:
            tid = m_cr.group(1)
            b = self._body()
            if b.get("manual"):
                with LOCK:
                    studio = load_studio()
                    data = load(studio)
                    for idx, x in enumerate(data):
                        if x["id"] == tid:
                            next_r = max([c["round_idx"] for c in x["chronicle"]], default=0) + 1
                            entry = normalize_chronicle_item({
                                "round_idx": next_r,
                                "tag": b.get("tag") or "手动纪要",
                                "keys": b.get("keys") or [],
                                "summary": b.get("summary") or "",
                            }, next_r)
                            if not entry["summary"]:
                                return self._json({"error": "纪要内容不能为空"}, 400)
                            x["chronicle"].append(entry)
                            x["updated"] = time.time()
                            data[idx] = normalize_thread(x, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})
                            saved = dict(data[idx])
                            saved["stats"] = thread_stats(data[idx], studio)
                            save(data)
                            return self._json({"thread": saved, "info": {"added": 1, "total": len(saved["chronicle"])}})
                return self._json({"error": "not found"}, 404)

            with LOCK:
                studio = load_studio()
                data = load(studio)
                target = next((copy.deepcopy(x) for x in data if x["id"] == tid), None)
            if not target:
                return self._json({"error": "not found"}, 404)
            try:
                updated_t, info = record_chronicle_entries(studio, target)
            except Exception as exc:
                return self._json({"error": str(exc)}, 500)
            with LOCK:
                studio = load_studio()
                data = load(studio)
                for idx, x in enumerate(data):
                    if x["id"] == tid:
                        x["chronicle"] = updated_t["chronicle"]
                        x["updated"] = time.time()
                        data[idx] = normalize_thread(x, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})
                        saved = dict(data[idx])
                        saved["stats"] = thread_stats(data[idx], studio)
                        save(data)
                        return self._json({"thread": saved, "info": info})
            return self._json({"error": "not found"}, 404)

        # POST /api/threads/<id>/compact_stream -> 流式进度压缩（支持实时进度推送与客户端断开秒级取消）
        m_comps = re.match(r"^/api/threads/([^/]+)/compact_stream$", p)
        if m_comps:
            tid = m_comps.group(1)
            b = self._body()
            with LOCK:
                studio = load_studio()
                data = load(studio)
                target = next((copy.deepcopy(x) for x in data if x["id"] == tid), None)
            if not target:
                return self._json({"error": "not found"}, 404)
            keep_recent = b.get("keep_recent")
            target_upto = b.get("target_upto")
            req_mode = b.get("mode")

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            ev_q = queue.Queue()
            cancel_tok = CompactCancelToken()
            t_start = time.time()

            def _prog(stage, msg, chars=0):
                ev_q.put({
                    "type": "progress",
                    "stage": stage,
                    "message": msg,
                    "chars": chars,
                    "elapsed_s": round(time.time() - t_start, 1),
                })

            def _worker():
                try:
                    updated_t, info = compact_thread_memory(
                        studio, target,
                        keep_recent=keep_recent,
                        target_upto=target_upto,
                        mode=req_mode,
                        progress_cb=_prog,
                        cancel_token=cancel_tok,
                    )
                    if cancel_tok.is_cancelled():
                        ev_q.put({"type": "cancelled"})
                        return
                    saved_res = None
                    with LOCK:
                        cur_studio = load_studio()
                        cur_data = load(cur_studio)
                        for idx, x in enumerate(cur_data):
                            if x["id"] == tid:
                                x["memory"] = updated_t["memory"]
                                x["memory_upto"] = min(updated_t["memory_upto"], len(x["messages"]))
                                x["memory_updated"] = updated_t["memory_updated"]
                                x["chronicle"] = updated_t["chronicle"]
                                x["updated"] = time.time()
                                cur_data[idx] = normalize_thread(
                                    x,
                                    {z["id"] for z in cur_studio["zones"]},
                                    {m["id"] for m in cur_studio["modules"]},
                                )
                                saved_res = dict(cur_data[idx])
                                saved_res["stats"] = thread_stats(cur_data[idx], cur_studio)
                                save(cur_data)
                                break
                    if saved_res is None:
                        ev_q.put({"type": "error", "error": "会话不存在"})
                    else:
                        ev_q.put({"type": "done", "thread": saved_res, "info": info})
                except CompactionCancelled:
                    ev_q.put({"type": "cancelled"})
                except Exception as exc:
                    ev_q.put({"type": "error", "error": str(exc)})

            th = threading.Thread(target=_worker, daemon=True)
            th.start()
            try:
                while True:
                    try:
                        ev = ev_q.get(timeout=1.8)
                    except queue.Empty:
                        self._write_sse_chunk(b": ping\n\n")
                        continue
                    self._emit_sse_json(ev)
                    if ev.get("type") in ("done", "error", "cancelled"):
                        self._write_sse_chunk(b"data: [DONE]\n\n")
                        break
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                cancel_tok.cancel()
            return

        # POST /api/threads/<id>/compact -> 一键压缩（向后兼容非流式 JSON 接口）
        m_comp = re.match(r"^/api/threads/([^/]+)/compact$", p)
        if m_comp:
            tid = m_comp.group(1)
            b = self._body()
            with LOCK:
                studio = load_studio()
                data = load(studio)
                target = next((copy.deepcopy(x) for x in data if x["id"] == tid), None)
            if not target:
                return self._json({"error": "not found"}, 404)
            keep_recent = b.get("keep_recent")
            target_upto = b.get("target_upto")
            req_mode = b.get("mode")
            try:
                updated_t, info = compact_thread_memory(
                    studio, target, keep_recent=keep_recent, target_upto=target_upto, mode=req_mode
                )
            except Exception as exc:
                return self._json({"error": str(exc)}, 500)
            with LOCK:
                studio = load_studio()
                data = load(studio)
                for idx, x in enumerate(data):
                    if x["id"] == tid:
                        x["memory"] = updated_t["memory"]
                        x["memory_upto"] = min(updated_t["memory_upto"], len(x["messages"]))
                        x["memory_updated"] = updated_t["memory_updated"]
                        x["chronicle"] = updated_t["chronicle"]
                        x["updated"] = time.time()
                        data[idx] = normalize_thread(x, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})
                        saved = dict(data[idx])
                        saved["stats"] = thread_stats(data[idx], studio)
                        save(data)
                        return self._json({"thread": saved, "info": info})
            return self._json({"error": "not found"}, 404)

        m_rst = re.match(r"^/api/threads/([^/]+)/reset_memory$", p)
        if m_rst:
            tid = m_rst.group(1)
            b = self._body()
            clear_text = bool(b.get("clear_text", True))
            clear_chron = bool(b.get("clear_chronicle", False))
            with LOCK:
                studio = load_studio()
                data = load(studio)
                for idx, x in enumerate(data):
                    if x["id"] == tid:
                        x["memory_upto"] = 0
                        if clear_text:
                            x["memory"] = ""
                        if clear_chron:
                            x["chronicle"] = []
                        x["updated"] = time.time()
                        data[idx] = normalize_thread(x, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})
                        saved = dict(data[idx])
                        saved["stats"] = thread_stats(data[idx], studio)
                        save(data)
                        return self._json(saved)
            return self._json({"error": "not found"}, 404)

        return self._json({"error": "not found"}, 404)

    # ---------- PUT 路由 ----------
    def do_PUT(self):
        p = urlparse(self.path).path
        b = self._body()

        if p == "/api/studio":
            with LOCK:
                studio = load_studio()
                if "global_prompt" in b:
                    studio["global_prompt"] = str(b["global_prompt"] or "")
                if "use_global_prompt" in b:
                    studio["use_global_prompt"] = bool(b["use_global_prompt"])
                studio = save_studio(studio)
            return self._json(studio)

        # PUT /api/zones/<zid>/worldbook/<eid>
        m_wbu = re.match(r"^/api/zones/([^/]+)/worldbook/([^/]+)$", p)
        if m_wbu:
            zid, eid = m_wbu.group(1), m_wbu.group(2)
            with LOCK:
                studio = load_studio()
                for zi, z in enumerate(studio["zones"]):
                    if z["id"] == zid:
                        for ei, e in enumerate(z["worldbook"]):
                            if e["id"] == eid:
                                merged = dict(e)
                                for f in ("title", "keys", "content", "always", "enabled"):
                                    if f in b:
                                        merged[f] = b[f]
                                z["worldbook"][ei] = normalize_wb_entry(merged)
                                z["updated"] = time.time()
                                studio["zones"][zi] = normalize_zone(z)
                                studio = save_studio(studio)
                                return self._json({"entry": studio["zones"][zi]["worldbook"][ei], "studio": studio})
            return self._json({"error": "not found"}, 404)

        if p.startswith("/api/zones/"):
            zid = p.rsplit("/", 1)[-1]
            with LOCK:
                studio = load_studio()
                for idx, z in enumerate(studio["zones"]):
                    if z["id"] == zid:
                        for f in ("name", "desc", "prompt", "glossary", "module_ids", "worldbook"):
                            if f in b:
                                z[f] = b[f]
                        z["updated"] = time.time()
                        studio["zones"][idx] = normalize_zone(z)
                        studio = save_studio(studio)
                        return self._json({"zone": studio["zones"][idx], "studio": studio})
            return self._json({"error": "not found"}, 404)

        if p.startswith("/api/modules/"):
            mid = p.rsplit("/", 1)[-1]
            with LOCK:
                studio = load_studio()
                for idx, m in enumerate(studio["modules"]):
                    if m["id"] == mid:
                        for f in ("name", "category", "content"):
                            if f in b:
                                m[f] = b[f]
                        studio["modules"][idx] = normalize_module(m)
                        studio = save_studio(studio)
                        return self._json({"module": studio["modules"][idx], "studio": studio})
            return self._json({"error": "not found"}, 404)

        # PUT /api/threads/<tid>/chronicle/<cid>
        m_cru = re.match(r"^/api/threads/([^/]+)/chronicle/([^/]+)$", p)
        if m_cru:
            tid, cid = m_cru.group(1), m_cru.group(2)
            with LOCK:
                studio = load_studio()
                data = load(studio)
                for ti, t in enumerate(data):
                    if t["id"] == tid:
                        for ci, c in enumerate(t["chronicle"]):
                            if c["id"] == cid:
                                merged = dict(c)
                                for f in ("tag", "keys", "summary"):
                                    if f in b:
                                        merged[f] = b[f]
                                t["chronicle"][ci] = normalize_chronicle_item(merged, c["round_idx"])
                                t["updated"] = time.time()
                                data[ti] = normalize_thread(t, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})
                                save(data)
                                saved = dict(data[ti])
                                saved["stats"] = thread_stats(data[ti], studio)
                                return self._json(saved)
            return self._json({"error": "not found"}, 404)

        if p.startswith("/api/threads/"):
            tid = p.rsplit("/", 1)[-1]
            with LOCK:
                studio = load_studio()
                valid_z = {z["id"] for z in studio["zones"]}
                valid_m = {m["id"] for m in studio["modules"]}
                data = load(studio)
                for idx, t in enumerate(data):
                    if t["id"] == tid:
                        if "messages" in b and isinstance(b["messages"], list):
                            old_raw_map = {}
                            for om in (t.get("messages") or []):
                                if om.get("role") == "assistant" and ("_raw_content" in om or "_raw_reasoning" in om):
                                    kc = (om.get("content") or "").strip()
                                    if kc:
                                        old_raw_map[kc] = (om.get("_raw_content"), om.get("_raw_reasoning"))
                            merged_msgs = []
                            for nm in b["messages"]:
                                if isinstance(nm, dict) and nm.get("role") == "assistant" and "_raw_content" not in nm and "_raw_reasoning" not in nm:
                                    kc = (nm.get("content") or "").strip()
                                    hit = old_raw_map.get(kc)
                                    if hit:
                                        nm = dict(nm)
                                        if hit[0] is not None:
                                            nm["_raw_content"] = hit[0]
                                        if hit[1] is not None:
                                            nm["_raw_reasoning"] = hit[1]
                                merged_msgs.append(nm)
                            t["messages"] = merged_msgs
                        for field in ("zone_id", "title", "memory", "memory_upto",
                                      "chronicle", "last_choices", "glossary", "module_ids", "corrections"):
                            if field in b:
                                t[field] = b[field]
                        if "settings" in b and isinstance(b["settings"], dict):
                            t["settings"].update(b["settings"])
                        t["updated"] = time.time()
                        data[idx] = normalize_thread(t, valid_z, valid_m)
                        save(data)
                        res = dict(data[idx])
                        res["stats"] = thread_stats(data[idx], studio)
                        return self._json(res)
            return self._json({"error": "not found"}, 404)
        return self._json({"error": "not found"}, 404)

    # ---------- DELETE 路由 ----------
    def do_DELETE(self):
        p = urlparse(self.path).path

        m_wbd = re.match(r"^/api/zones/([^/]+)/worldbook/([^/]+)$", p)
        if m_wbd:
            zid, eid = m_wbd.group(1), m_wbd.group(2)
            with LOCK:
                studio = load_studio()
                for zi, z in enumerate(studio["zones"]):
                    if z["id"] == zid:
                        z["worldbook"] = [e for e in z["worldbook"] if e["id"] != eid]
                        z["updated"] = time.time()
                        studio["zones"][zi] = normalize_zone(z)
                        studio = save_studio(studio)
                        return self._json({"ok": True, "studio": studio})
            return self._json({"error": "not found"}, 404)

        if p.startswith("/api/zones/"):
            zid = p.rsplit("/", 1)[-1]
            if zid == "default":
                return self._json({"error": "默认书架不可删除"}, 400)
            with LOCK:
                studio = load_studio()
                studio["zones"] = [z for z in studio["zones"] if z["id"] != zid]
                studio = save_studio(studio)
                data = load(studio)
                for t in data:
                    if t["zone_id"] == zid:
                        t["zone_id"] = "default"
                save(data)
            return self._json({"ok": True, "studio": studio})

        if p.startswith("/api/modules/"):
            mid = p.rsplit("/", 1)[-1]
            with LOCK:
                studio = load_studio()
                studio["modules"] = [m for m in studio["modules"] if m["id"] != mid]
                studio = save_studio(studio)
                data = load(studio)
                for t in data:
                    if mid in (t.get("module_ids") or []):
                        t["module_ids"] = [x for x in t["module_ids"] if x != mid]
                save(data)
            return self._json({"ok": True, "studio": studio})

        m_crd = re.match(r"^/api/threads/([^/]+)/chronicle/([^/]+)$", p)
        if m_crd:
            tid, cid = m_crd.group(1), m_crd.group(2)
            with LOCK:
                studio = load_studio()
                data = load(studio)
                for ti, t in enumerate(data):
                    if t["id"] == tid:
                        t["chronicle"] = [c for c in t["chronicle"] if c["id"] != cid]
                        t["updated"] = time.time()
                        data[ti] = normalize_thread(t, {z["id"] for z in studio["zones"]}, {m["id"] for m in studio["modules"]})
                        save(data)
                        saved = dict(data[ti])
                        saved["stats"] = thread_stats(data[ti], studio)
                        return self._json(saved)
            return self._json({"error": "not found"}, 404)

        if p.startswith("/api/threads/"):
            tid = p.rsplit("/", 1)[-1]
            with LOCK:
                studio = load_studio()
                data = load(studio)
                save([t for t in data if t["id"] != tid])
            return self._json({"ok": True})
        return self._json({"error": "not found"}, 404)


def main():
    ROOT.mkdir(parents=True, exist_ok=True)
    load_studio()
    srv = ThreadingHTTPServer((HOST, PORT), H)
    srv.daemon_threads = True
    print("symchat v5 on %s:%d data=%s" % (HOST, PORT, ROOT))
    srv.serve_forever()


if __name__ == "__main__":
    main()
