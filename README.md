# 子代理自救（dsh-subagent-model-rescue）

Repairs stored DSH subagent sessions whose recorded provider/model no longer exists, and switches a repeatedly failing subagent route to a configured fallback.

- Settings page: ordered fallback list, failure threshold (default 5), failure window, startup/open-time sweep, dry-run, audit log.
- Writes only one appended `model/selection` event per repair, through `ctx.sessionPersistence` (cold sessions) or `Session.append()` (live sessions). Never rewrites history, never touches `request/header`, never writes zstd by hand.
- Tools: `subagent_model_status`, `subagent_model_repair` (dry-run by default), `subagent_model_config`, `subagent_inventory`, `subagent_close`, `subagent_archive`, `subagent_unarchive`, `subagent_delete` (confirm required), `subagent_capacity`.

See `docs/DETAIL.md` for configuration and boundaries.

Install this directory with `plugin_manager install_bundle`, then restart `dsh web`.