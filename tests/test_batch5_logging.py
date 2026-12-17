"""Batch 5 TDD regression tests: rotating log handler, pattern + live secret redaction."""

from __future__ import annotations

import logging
from pathlib import Path

from engine.logging_config import (
    LOG_BACKUP_COUNT,
    LOG_MAX_BYTES,
    SecretRedactingFilter,
    configure_logging,
    register_runtime_secret_provider,
    scrub_log_text,
)


class TestBatch5SecretRedactingLogging:
    def test_scrub_log_text_redacts_regex_patterns_and_exact_runtime_secrets(self):
        runtime_secrets = ["custom-unstructured-runtime-token-999", "another-key-xyz"]
        sample = (
            "Auth failed: Bearer super-bearer-tok; sk-proj-abc123456789; "
            "AIzaSyDummyKeyValue1234567890; custom-unstructured-runtime-token-999; "
            "x-api-key: another-key-xyz"
        )
        cleaned = scrub_log_text(sample, runtime_secrets)
        assert "super-bearer-tok" not in cleaned
        assert "sk-proj-abc123456789" not in cleaned
        assert "AIzaSyDummyKeyValue1234567890" not in cleaned
        assert "custom-unstructured-runtime-token-999" not in cleaned
        assert "another-key-xyz" not in cleaned
        assert "[REDACTED]" in cleaned

    def test_rotating_file_logger_writes_and_redacts_live_app_secrets_and_tracebacks(
        self, tmp_path: Path
    ):
        assert LOG_MAX_BYTES == 5 * 1024 * 1024
        assert LOG_BACKUP_COUNT == 5

        live_secrets = {"provider_key:custom": "UNSTRUCTURED_SECRET_VALUE_4242"}
        log_dir = tmp_path / "logs"

        log_path = configure_logging(
            log_dir=log_dir,
            runtime_secrets_getter=live_secrets.values,
            logger_name="ragshell.test.batch5",
        )
        assert log_path.parent == log_dir
        test_logger = logging.getLogger("ragshell.test.batch5")

        try:
            test_logger.info(
                "Connecting using token=%s and Bearer my-bearer-secret",
                "UNSTRUCTURED_SECRET_VALUE_4242",
            )
            # Simulate secret inside an exception traceback as well
            try:
                raise RuntimeError("Upstream rejected key UNSTRUCTURED_SECRET_VALUE_4242 cleanly")
            except RuntimeError:
                test_logger.exception("Request failed during call")

            for handler in test_logger.handlers:
                handler.flush()

            content = log_path.read_text(encoding="utf-8")
            assert "UNSTRUCTURED_SECRET_VALUE_4242" not in content
            assert "my-bearer-secret" not in content
            assert "Request failed during call" in content
            assert "[REDACTED]" in content
        finally:
            for h in list(test_logger.handlers):
                test_logger.removeHandler(h)
                h.close()

    def test_dynamic_provider_registration_works_for_subsequent_secret_updates(self):
        store_dict: dict[str, str] = {}
        unregister = register_runtime_secret_provider(store_dict.values)
        try:
            store_dict["k"] = "rotated-secret-98765"
            flt = SecretRedactingFilter()
            rec = logging.LogRecord(
                name="test",
                level=logging.WARNING,
                pathname=__file__,
                lineno=1,
                msg="Header leaked: %s",
                args=("rotated-secret-98765",),
                exc_info=None,
            )
            assert flt.filter(rec) is True
            assert "rotated-secret-98765" not in str(rec.msg)
            assert "[REDACTED]" in str(rec.msg)
        finally:
            unregister()
