from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import ocria1_run as r  # noqa: E402


def test_the_markdown_fence_the_model_writes_is_removed_and_plain_text_is_untouched() -> None:
    assert r.strip_fence("```markdown\nrow 000 a\nrow 001 b\n```") == "row 000 a\nrow 001 b"
    assert r.strip_fence("plain\ntext") == "plain\ntext"
    assert r.strip_fence("") == ""


def test_messages_follow_the_card_system_prompt_then_one_image_and_no_user_text() -> None:
    messages = r.build_messages("SYSTEM PROMPT", image="IMG")
    assert messages[0] == {"role": "system", "content": [{"type": "text", "text": "SYSTEM PROMPT"}]}
    assert messages[1] == {"role": "user", "content": [{"type": "image", "image": "IMG"}]}
    assert len(messages) == 2


def test_each_record_gets_a_text_file_beside_it_for_the_scorer(tmp_path: Path) -> None:
    (tmp_path / "a.json").write_text(json.dumps({"image": "a.jpg", "result": {"text": "hello\nworld", "new_tokens": 4}}))
    (tmp_path / "b.json").write_text(json.dumps({"image": "b.jpg", "error": "boom"}))
    assert r.write_texts(tmp_path) == 1
    assert (tmp_path / "a.txt").read_text() == "hello\nworld"
    assert not (tmp_path / "b.txt").exists(), "a failed image has no text"
