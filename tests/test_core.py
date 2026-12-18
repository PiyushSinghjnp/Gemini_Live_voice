"""Behaviour contracts for the Gemini Live backend core (no network: Google calls are stubbed)."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest


def _stub_google(core, monkeypatch):
    calls = []

    def fake(url, key, body=None):
        calls.append({"url": url, "key": key, "body": body})
        if url.startswith(core.TOKEN_URL):
            return {"name": "auth_tokens/test-token"}
        return {"models": [
            {"name": "models/gemini-live-duplex-1"},
            {"name": "models/gemini-4-live", "displayName": "Gemini 4 Live",
             "supportedGenerationMethods": ["bidiGenerateContent"]},
            {"name": "models/gemini-3.8-live", "displayName": "Gemini 3.8 Live",
             "supportedGenerationMethods": ["bidiGenerateContent"]},
            {"name": "models/gemini-3.5-transcribe-live", "displayName": "Transcribe",
             "supportedGenerationMethods": ["bidiGenerateContent"]},
            {"name": "models/gemini-3.6-flash", "supportedGenerationMethods": ["generateContent"]},
        ]}

    monkeypatch.setattr(core, "_google_request", fake)
    return calls


def test_chat_privacy_and_invalid_context_rows(home, core):
    context = {
        "chat_title": "private-title",
        "recent": [None, {"text": "private-message"}],
        "threads": [{"title": "private-title", "on_screen": True, "latest": "private-preview"},
                    {"title": "another-thread", "on_screen": False}],
        "target_thread": {"source": "open_chat", "title": "private-title"},
        "mcp": [{"server": "bad", "tools": 17}],
    }
    settings = core.load_settings()
    private = core.build_system_instruction({**settings, "share_chat_context": False}, persona="hermes", context=context)
    assert "private-" not in private
    assert "another-thread" in private
    assert "private-message" in core.build_system_instruction(settings, persona="hermes", context=context)
    context["recent"] = 123
    assert "private-message" not in core.build_system_instruction(settings, persona="hermes", context=context)


def test_windows_system_queries(home, core, monkeypatch):
    if os.name != "nt":
        return
    monkeypatch.setattr(core, "load_settings", lambda: {"system_checks": True})
    for name in ("uptime", "load", "os", "disk", "memory", "top_processes"):
        assert core.system_check(name)["output"], name


def test_gemini_4_thinking_is_locked_and_scoped_to_each_session(home, core, monkeypatch):
    home.write(env="GEMINI_LIVE_API_KEY=sk-test-123\n")
    calls = _stub_google(core, monkeypatch)
    for level in ("low", "medium", "HIGH"):
        result = core.create_session({"model": "models/gemini-4-live", "thinking_level": level})
        setup = calls[-1]["body"]["bidiGenerateContentSetup"]
        assert result["thinking_level"] == level.lower()
        assert setup["generationConfig"]["thinkingConfig"] == {"thinkingLevel": level.upper()}
        assert all(d["behavior"] == "NON_BLOCKING" for d in setup["tools"][0]["functionDeclarations"])
        assert {"googleSearch": {}} in setup["tools"]
    for request in ({"model": "gemini-4-live"}, {"model": "gemini-4-live", "thinking_level": "minimal"}):
        assert core.create_session(request)["thinking_level"] == "minimal"
        setup = calls[-1]["body"]["bidiGenerateContentSetup"]
        assert "thinkingConfig" not in setup["generationConfig"]
        assert all("behavior" not in d for d in setup["tools"][0]["functionDeclarations"])
    with pytest.raises(core.GeminiApiError, match="thinking level"):
        core.create_session({"model": "gemini-4-live", "thinking_level": "XHIGH"})


def test_session_locks_setup_and_never_returns_the_key(home, core, monkeypatch):
    home.write(env="GEMINI_LIVE_API_KEY=sk-test-123\n")
    calls = _stub_google(core, monkeypatch)
    out = core.create_session({"voice": "Kore", "persona": "concise"})

    assert out["token"] == "auth_tokens/test-token"
    assert "sk-test-123" not in json.dumps(out)
    mint = calls[-1]
    assert mint["key"] == "sk-test-123" and mint["body"]["uses"] == 1
    setup = mint["body"]["bidiGenerateContentSetup"]
    assert setup["model"] == "models/gemini-4-live"
    instruction = setup["systemInstruction"]["parts"][0]["text"]
    assert "silently outline connected scenes" in instruction
    assert "Follow updated remaining-time cues silently" in instruction
    assert setup["generationConfig"]["speechConfig"]["voiceConfig"]["prebuiltVoiceConfig"]["voiceName"] == "Kore"
    names = {d["name"] for d in setup["tools"][0]["functionDeclarations"]}
    assert {"ask_hermes", "steer_hermes", "list_threads", "message_thread", "recall_memory", "end_call"} <= names
    assert {r["name"] for r in out["tools"]} == names  # every declared tool has a client route


def test_profile_key_resolution_is_scoped(home, core, tmp_path):
    from agent.secret_scope import build_profile_secret_scope, reset_secret_scope, set_secret_scope

    home.write(env="GEMINI_API_KEY=key-from-a\n")
    other = tmp_path / "other"
    other.mkdir()
    (other / ".env").write_text("GOOGLE_API_KEY=key-from-b\n", encoding="utf-8")
    assert core.resolve_api_key() == ("key-from-a", "GEMINI_API_KEY")
    token = set_secret_scope(build_profile_secret_scope(other), profile_home=str(other))
    try:
        assert core.resolve_api_key() == ("key-from-b", "GOOGLE_API_KEY")
    finally:
        reset_secret_scope(token)


def test_no_key_is_a_clear_412(home, core):
    try:
        core.create_session({})
    except core.GeminiApiError as exc:
        assert exc.status == 412 and "key" in str(exc).lower()
    else:
        raise AssertionError("expected GeminiApiError")


def test_overrides_are_validated(home, core, monkeypatch):
    home.write(env="GEMINI_LIVE_API_KEY=k\n")
    calls = _stub_google(core, monkeypatch)
    try:
        core.create_session({"model": "../../etc/passwd"})
    except core.GeminiApiError as exc:
        assert exc.status == 400
    else:
        raise AssertionError("bad model accepted")
    for old in ('gemini-2.5-flash-native-audio-latest', 'models/gemini-3.8-live'):
        with pytest.raises(core.GeminiApiError, match='Only Gemini 4 Live'):
            core.create_session({'model': old})
    assert not calls
    out = core.create_session({"persona": "not-a-persona", "voice": "x; rm -rf"})
    assert out["persona"] == "hermes" and out["voice"] == core.DEFAULT_VOICE
    assert calls[-1]["body"]["bidiGenerateContentSetup"]["model"] == "models/gemini-4-live"


def test_settings_drive_tools_and_personas(home, core, monkeypatch):
    home.write(
        config=("plugins:\n  entries:\n    gemini-live-voice:\n      settings:\n        system_checks: true\n"
                "        thread_control: false\n        google_search: false\n        model: gemini-3.8-live-extended-thinking\n"
                "        custom_personas: {Pirate Captain: 'Talk like a friendly pirate.'}\n"),
        env="GEMINI_LIVE_API_KEY=k\n")
    calls = _stub_google(core, monkeypatch)
    out = core.create_session({"persona": "pirate-captain"})
    setup = calls[-1]["body"]["bidiGenerateContentSetup"]
    names = {d["name"] for d in setup["tools"][0]["functionDeclarations"]}
    assert "system_check" in names and "list_threads" not in names and "steer_hermes" in names
    assert not any("googleSearch" in t for t in setup["tools"])
    assert setup["model"] == "models/gemini-4-live"
    assert out["persona"] == "pirate-captain"
    assert "friendly pirate" in setup["systemInstruction"]["parts"][0]["text"]


def test_resume_handle_and_context_ride_in_the_locked_setup(home, core, monkeypatch):
    home.write(env="GEMINI_LIVE_API_KEY=k\n")
    calls = _stub_google(core, monkeypatch)
    core.create_session({"resume_handle": "CiQabc123-handle", "context": {
        "chat_title": "Fix the build", "recent": [{"role": "user", "text": "the CI is red"}]}})
    setup = calls[-1]["body"]["bidiGenerateContentSetup"]
    assert setup["sessionResumption"] == {"handle": "CiQabc123-handle"}
    text = setup["systemInstruction"]["parts"][0]["text"]
    assert "Fix the build" in text and "the CI is red" in text


def test_model_list_keeps_conversational_live_models(home, core, monkeypatch):
    _stub_google(core, monkeypatch)
    ids = [m["id"] for m in core.list_live_models("k2")]
    assert ids == ["gemini-4-live", "gemini-live-duplex-1"]
    assert "gemini-3.5-transcribe-live" in [m["id"] for m in core.list_live_models("k2", include_all=True)]


def test_builtin_memory_recall(home, core):
    (home.path / "memories" / "USER.md").write_text(
        "User prefers metric units.\n§\nProject codename is BLUEBIRD.\n", encoding="utf-8")
    out = core.recall_memory("what is the codename of the project")
    assert any("BLUEBIRD" in e for e in out["builtin"])
    assert not any("metric" in e for e in out["builtin"])


def test_builtin_memory_ranks_by_distinct_keyword_hits(home, core):
    low_matches = [f"Entry {i}: deploy deploy deploy notes." for i in range(13)]
    (home.path / "memories" / "USER.md").write_text(
        "\n§\n".join([
            "First tie: deploy checklist.",
            *low_matches,
            "Second tie: deploy runbook.",
            "Three hits: deploy staging cluster.",
        ]),
        encoding="utf-8",
    )
    (home.path / "memories" / "MEMORY.md").write_text(
        "Best match: deploy staging cluster rollback steps.\n§\nUnrelated grocery list.\n",
        encoding="utf-8",
    )
    hits = core._builtin_memory("deploy staging cluster rollback")
    assert len(hits) == 12
    assert hits[0].startswith("Best match:")
    assert hits[1].startswith("Three hits:")
    assert hits[2].startswith("First tie:")
    assert hits[3].startswith("Entry 0:")
    assert not any("Unrelated" in e for e in hits)


def test_delegation_tool_contract_and_thread_control_toggle(home, core):
    catalog = core.tool_catalog({**core.DEFAULT_SETTINGS, "thread_control": True})
    names = [t["declaration"]["name"] for t in catalog]
    decls = {t["declaration"]["name"]: t["declaration"] for t in catalog}

    assert names.index("steer_hermes") == names.index("ask_hermes") + 1
    assert decls["ask_hermes"]["parameters"]["required"] == ["request"]
    assert "where" in decls["ask_hermes"]["parameters"]["properties"]
    assert decls["steer_hermes"]["parameters"]["required"] == ["message"]
    assert "delegation_id" in decls["steer_hermes"]["parameters"]["properties"]
    assert decls["message_thread"]["parameters"]["required"] == ["message"]
    assert "thread_id" in decls["message_thread"]["parameters"]["properties"]

    off_catalog = core.tool_catalog({**core.DEFAULT_SETTINGS, "thread_control": False})
    off_names = {t["declaration"]["name"] for t in off_catalog}
    assert "steer_hermes" in off_names
    assert "message_thread" not in off_names
    assert "list_threads" not in off_names


def test_system_checks_are_opt_in_and_fixed(home, core):
    assert "error" in core.system_check("time")
    home.write(config="plugins:\n  entries:\n    gemini-live-voice:\n      settings:\n        system_checks: true\n")
    assert core.system_check("time")["output"]
    assert "error" in core.system_check("rm -rf /")


def test_condense_messages_is_speakable():
    import glive_core as core
    rows = core.condense_messages([
        {"role": "user", "content": "deploy it"},
        {"role": "assistant", "content": None, "tool_calls": [{"function": {"name": "terminal"}}]},
        {"role": "tool", "name": "terminal", "content": "ok"},
        {"role": "assistant", "content": [{"type": "text", "text": "Deployed   to prod."}]},
    ], limit=8)
    assert rows[-1] == {"role": "assistant", "text": "Deployed to prod."}
    assert rows[1]["text"] == "[calling terminal]"


def test_mcp_catalog_reaches_the_instructions_and_can_be_turned_off(home, core, monkeypatch):
    home.write(env="GEMINI_LIVE_API_KEY=k\n")
    calls = _stub_google(core, monkeypatch)
    core.create_session({"context": {"mcp": [{"server": "ledger", "tools": ["mcp_ledger_search", "bad name;rm"]}]}})
    setup = calls[-1]["body"]["bidiGenerateContentSetup"]
    text = setup["systemInstruction"]["parts"][0]["text"]
    assert "- ledger: mcp_ledger_search, badnamerm" in text
    names = {d["name"] for d in setup["tools"][0]["functionDeclarations"]}
    assert {"list_mcp_tools", "use_mcp_tool"} <= names

    home.write(config="plugins:\n  entries:\n    gemini-live-voice:\n      settings:\n        mcp_tools: false\n",
               env="GEMINI_LIVE_API_KEY=k\n")
    core.create_session({"context": {"mcp": [{"server": "ledger", "tools": ["mcp_ledger_search"]}]}})
    setup = calls[-1]["body"]["bidiGenerateContentSetup"]
    assert "MCP tools connected" not in setup["systemInstruction"]["parts"][0]["text"]
    assert "use_mcp_tool" not in {d["name"] for d in setup["tools"][0]["functionDeclarations"]}


def test_external_memory_goes_through_hermes_not_a_private_import(home, core, monkeypatch):
    monkeypatch.setattr(core, "_active_memory_provider_name", lambda: "honcho")
    out = core.recall_memory("how I like apps to look")
    assert out["provider"] == "honcho" and "ask_hermes" in out["note"]
    source = Path(core.__file__).read_text(encoding="utf-8")
    assert "plugins.memory" not in source


def test_session_can_drop_search_after_a_quota_close(home, core, monkeypatch):
    home.write(env="GEMINI_LIVE_API_KEY=k\n")
    calls = _stub_google(core, monkeypatch)
    core.create_session({"no_search": True})
    setup = next(c for c in calls if c["url"].startswith(core.TOKEN_URL))["body"]["bidiGenerateContentSetup"]
    assert not any("googleSearch" in t for t in setup["tools"])



def test_voice_tries_before_it_says_no(home, core):
    text = core.build_system_instruction(core.load_settings(), persona="hermes", context={})
    assert "unless you tried ask_hermes first" in text
    assert "still do the job" in text
    assert "answer once without echoing the question" in text
    assert "Repeat when the user requests it" in text
    assert "if the update confirms it" in text
    assert "first person" in text
    assert "HER-meez" in text
    assert "answer the pending question once in that style" in text
    assert "Model interruption frequency" not in text
    assert "Follow updated remaining-time cues silently" in text
    assert "ask the user where" not in text.lower()
    assert core._POLICY.count("[Hermes update]") == 1


class _FakePhone:
    def __init__(self, grants=("alarms.manage", "reminders.read", "reminders.write"), result=None):
        self.grants, self.result, self.calls = list(grants), result or {"status": "succeeded"}, []

    def dispatch(self, name, args):
        self.calls.append((name, args))
        if name == "mobile_devices":
            return json.dumps({"profile": "default", "devices": [{"id": "d1", "grants": self.grants}]})
        return json.dumps({"id": "r1", "device_id": "d1", "profile": "default", "current_access": {}, **self.result})


def _tool_names(core, settings):
    return {t["declaration"]["name"] for t in core.tool_catalog(settings)}


def test_phone_tools_follow_the_grants_on_the_phone(home, core, monkeypatch):
    settings = core.load_settings()
    monkeypatch.setattr(core, "_phone_registry", lambda: None)
    assert not any(n.startswith("mobile_") for n in _tool_names(core, settings))

    monkeypatch.setattr(core, "_phone_registry", lambda: _FakePhone(grants=["alarms.manage"]))
    names = _tool_names(core, settings)
    assert {"mobile_alarm_create", "mobile_timer_start", "mobile_request_result"} <= names
    assert "mobile_reminder_create" not in names

    monkeypatch.setattr(core, "_phone_registry", lambda: _FakePhone(grants=["health.read", "location.read"]))
    assert not any(n.startswith("mobile_") for n in _tool_names(core, settings))

    monkeypatch.setattr(core, "_phone_registry", lambda: _FakePhone())
    assert "mobile_reminder_create" in _tool_names(core, settings)
    assert not any(n.startswith("mobile_") for n in _tool_names(core, {**settings, "phone_tools": False}))
    setup, routes = core.build_setup(settings, model=core.DEFAULT_MODEL, voice="Kore", persona="hermes", context={"time_zone": "Europe/London"})
    text = setup["systemInstruction"]["parts"][0]["text"]
    assert "iPhone is paired" in text and "Europe/London" in text
    assert {"name": "mobile_alarm_create", "where": "server"} in routes


def test_phone_tools_come_from_the_registry_only(core, monkeypatch):
    import sys
    import types

    class Registry:
        def __init__(self, entries):
            self.entries = entries

        def get_entry(self, name):
            return self.entries.get(name)

    loaded = []
    plugins = types.ModuleType("hermes_cli.plugins")
    plugins.discover_plugins = lambda: loaded.append(True)
    monkeypatch.setitem(sys.modules, "hermes_cli.plugins", plugins)
    tools_pkg = types.ModuleType("tools")
    registry_mod = types.ModuleType("tools.registry")
    monkeypatch.setitem(sys.modules, "tools", tools_pkg)
    monkeypatch.setitem(sys.modules, "tools.registry", registry_mod)

    registry_mod.registry = Registry({})
    assert core._phone_registry() is None
    assert core.run_phone_tool("mobile_alarm_create", {"time": "07:00"}) == {"error": core._PHONE_NOT_LOADED}
    assert "not loaded" in core._PHONE_NOT_LOADED
    registry_mod.registry = Registry({"mobile_alarm_create": object()})
    assert core._phone_registry() is registry_mod.registry
    assert loaded == []  # never loads other plugins itself


def test_phone_tool_calls_are_limited_and_honest(home, core, monkeypatch):
    phone = _FakePhone()
    monkeypatch.setattr(core, "_phone_registry", lambda: phone)
    out = core.run_server_tool("mobile_alarm_create", {"time": "07:15", "device_id": "other", "surprise": 1})
    name, sent = phone.calls[-1]
    assert name == "mobile_alarm_create" and sent["time"] == "07:15"
    assert "device_id" not in sent and "surprise" not in sent and sent["idempotency_key"]
    assert out["status"] == "succeeded" and out["request_id"] == "r1"
    assert "current_access" not in out and "device_id" not in out

    core.run_server_tool("mobile_alarm_create", {"time": "07:15"})
    assert phone.calls[-1][1]["idempotency_key"] == sent["idempotency_key"]

    phone.result = {"status": "pending"}
    assert "not done yet" in core.run_server_tool("mobile_timer_start", {"duration_seconds": 60})["note"]
    phone.result = {"status": "failed", "error": "no grant"}
    assert "did not happen" in core.run_server_tool("mobile_timer_start", {"duration_seconds": 61})["note"]

    assert "error" in core.run_server_tool("mobile_health_summary", {})
    assert "error" in core.run_server_tool("mobile_location", {})
    before = len(phone.calls)
    monkeypatch.setattr(core, "load_settings", lambda: {"phone_tools": False})
    assert "error" in core.run_server_tool("mobile_alarm_cancel", {"id": "a"})
    assert len(phone.calls) == before


def test_agent_is_named_after_the_profile(home, core):
    assert core.agent_name() == "Hermes"
    (core._home() / "profile.yaml").write_text("description: marketing\ndisplay_name: 'Reach'\n", encoding="utf-8")
    assert core.agent_name() == "Reach"
    (core._home() / "profile.yaml").write_text("ui_meta:\n  hermes-bots:\n    title: Soren\n", encoding="utf-8")
    assert core.agent_name() == "Soren"
    (core._home() / "profile.yaml").write_text("display_name: Reach\n", encoding="utf-8")
    settings = core.load_settings()
    text = core.build_system_instruction(settings, persona="hermes", context={})
    assert "You are Reach" in text and "Your name is Reach" in text
    assert "Speak of all background work as your own" in text and "never call yourself Hermes" in text
    assert "[Hermes update]" in text
    assert "HER-meez" not in text
    setup, _ = core.build_setup(settings, model=core.DEFAULT_MODEL, voice="Kore", persona="hermes", context={})
    decls = {d["name"]: d for d in setup["tools"][0]["functionDeclarations"]}
    assert "Hand a request to Reach" in decls["ask_hermes"]["description"]
    assert "Steer work Reach is running" in decls["steer_hermes"]["description"]


def test_hermes_identity_without_renaming_profile(home, core, monkeypatch):
    home.write(config="plugins:\n  entries:\n    gemini-live-voice:\n      settings:\n        use_profile_name: false\n",
               env="GEMINI_LIVE_API_KEY=sk-test-123\n")
    (core._home() / "profile.yaml").write_text("display_name: Banking\n", encoding="utf-8")
    calls = _stub_google(core, monkeypatch)
    status = core.status()
    assert core.agent_name() == "Banking"
    assert status["agent_name"] == "Hermes"
    assert {p["id"]: p["label"] for p in status["personas"]}["hermes"] == "Hermes"
    session = core.create_session({})
    assert session["persona_label"] == session["agent_name"] == "Hermes"
    setup = calls[-1]["body"]["bidiGenerateContentSetup"]
    assert "Your name is Hermes" in setup["systemInstruction"]["parts"][0]["text"]
    assert "Hand a request to Hermes" in json.dumps(setup["tools"])
    assert "Banking" not in json.dumps(setup)


def test_system_instruction_grounds_threads_target_and_active_task(home, core):
    settings = core.load_settings()
    context = {
        "chat_title": "Fix the build",
        "target_thread": {"thread_id": "live-2", "title": "Refactor auth", "status": "working", "source": "selected"},
        "threads": [
            {"thread_id": "live-1", "title": "Fix the build", "status": "idle", "working": False, "on_screen": True, "recency": "3m ago", "latest": "CI is red"},
            {"thread_id": "live-2", "title": "Refactor auth", "status": "working", "working": True, "selected": True, "recency": "just now", "latest": "editing middleware"},
        ],
        "active_task": {"request": "audit CI logs", "status": "working", "thread_title": "Fix the build", "last_tool": "terminal"},
    }
    text = core.build_system_instruction(settings, persona="hermes", context=context)
    assert "Current target thread for follow-ups: “Refactor auth”" in text
    assert "Refactor auth (working, target, just now): editing middleware" in text
    assert "Background work in flight for this call" in text
    assert "audit CI logs" in text
    assert "select_thread" in text
    assert "Never guess when a voice reference is ambiguous" in text

    # Respects thread_control=False by omitting thread tools and workspace thread snapshot
    no_threads = {**settings, "thread_control": False}
    text_off = core.build_system_instruction(no_threads, persona="hermes", context=context)
    assert "Current target thread for follow-ups" not in text_off
    assert "Active and recent threads when this call connected" not in text_off
    names_off = {t["declaration"]["name"] for t in core.tool_catalog(no_threads)}
    assert "select_thread" not in names_off and "list_threads" not in names_off

    # Default catalog exposes select_thread and where='target' + thread_ref on ask_hermes
    catalog = {t["declaration"]["name"]: t["declaration"] for t in core.tool_catalog(settings)}
    assert "select_thread" in catalog
    assert "target" in catalog["ask_hermes"]["parameters"]["properties"]["where"]["enum"]
    assert "thread_ref" in catalog["ask_hermes"]["parameters"]["properties"]


def test_metrics_only_initialize_missing_history(tmp_path):
    import runpy
    import pytest

    load = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "update_metrics.py"))["load_history"]
    path = tmp_path / "history.json"
    assert load(path)["days"] == {}
    for damaged in ("{", '{"days": []}'):
        path.write_text(damaged, encoding="utf-8")
        with pytest.raises(ValueError):
            load(path)
        assert path.read_text(encoding="utf-8") == damaged
    with pytest.raises(ValueError):
        load(tmp_path)

def test_duplex_is_opt_in_and_scoped(home, core, monkeypatch):
    home.write(env="GEMINI_LIVE_API_KEY=private-key\n")
    requests = []

    def google(url, key, body):
        requests.append((url, body))
        if url == core.INTERACTIONS_URL:
            return {"id": "test-interaction", "model": core.DUPLEX_MODEL}
        assert url == core.INTERACTIONS_URL + "/test-interaction/auth_tokens"
        return {"auth_token": "auth_tokens/session"}

    monkeypatch.setattr(core, "_google_request", google)
    for level in ("minimal", "low", "high"):
        session = core.create_session({"model": core.DUPLEX_MODEL, "thinking_level": level})
        body = requests[-2][1]
        assert body["store"] is False and body["generation_config"]["thinking_level"] == (
            "medium" if level == "minimal" else level)
        instruction = body["system_instruction"]
        assert "Answer ordinary questions and arithmetic directly from knowledge" in instruction
        assert "keep talking" not in instruction
        assert "answer the pending question once in that style" in instruction
        assert "Model interruption frequency: LOW" in instruction
        assert "Only the user can answer approvals" in instruction
        assert "Secrets stay private" in instruction
        assert session["interaction_id"] == "test-interaction"
        assert session["token"] == "auth_tokens/session" and "private-key" not in str(session)
        assert {t["name"] for t in body["tools"] if t["type"] == "function"} == {r["name"] for r in session["tools"]}
    assert core.load_settings()["model"] == "gemini-4-live"
