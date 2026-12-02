"""Unit tests for the Digital Time Capsule application."""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import app as web_app
import database as db_mod
import time_capsule as tc


class TestInheritanceAndPolymorphism(unittest.TestCase):
    def test_class_hierarchy(self) -> None:
        self.assertTrue(issubclass(tc.TextItem, tc.CapsuleItem))
        self.assertTrue(issubclass(tc.MediaItem, tc.CapsuleItem))
        self.assertTrue(issubclass(tc.PhotoItem, tc.MediaItem))
        self.assertTrue(issubclass(tc.VideoItem, tc.MediaItem))

        with self.assertRaises(TypeError):
            tc.CapsuleItem()  # type: ignore[abstract]
        with self.assertRaises(TypeError):
            tc.MediaItem("missing.jpg")  # type: ignore[abstract]

    def test_polymorphic_reveal_and_to_dict(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            photo = tmp_path / "sunset.png"
            video = tmp_path / "clip.mp4"
            photo.write_bytes(b"fake-png")
            video.write_bytes(b"fake-mp4")

            items: list[tc.CapsuleItem] = [
                tc.TextItem("Hello future!", title="Greeting"),
                tc.PhotoItem(photo, caption="Beach sunset"),
                tc.VideoItem(video, caption="Birthday"),
            ]

            revealed = [item.reveal() for item in items]
            serialized = [item.to_dict() for item in items]

            self.assertIn("Hello future!", revealed[0])
            self.assertIn("[Photo]", revealed[1])
            self.assertIn("[Video]", revealed[2])
            self.assertEqual([d["type"] for d in serialized], ["text", "photo", "video"])


class TestValidationAndEncapsulation(unittest.TestCase):
    def test_capsule_creation_defaults_and_validation(self) -> None:
        tomorrow = date.today() + timedelta(days=1)
        capsule = tc.TimeCapsule("Grad", "Alice", tomorrow)
        self.assertEqual(capsule.recipient, "Alice")
        self.assertFalse(capsule.is_sealed)
        self.assertTrue(capsule.is_locked)
        self.assertEqual(capsule.days_until_open, 1)

        with self.assertRaises(ValueError):
            tc.TimeCapsule("Bad", "Alice", date.today())
        with self.assertRaises(ValueError):
            tc.TimeCapsule("Bad", "Alice", date.today() - timedelta(days=5))
        with self.assertRaises(ValueError):
            tc.TimeCapsule("   ", "Alice", tomorrow)
        with self.assertRaises(ValueError):
            tc.TimeCapsule("Ok", "   ", tomorrow)

    def test_encapsulation_private_attributes_and_readonly_properties(self) -> None:
        tomorrow = date.today() + timedelta(days=3)
        capsule = tc.TimeCapsule("Secret", "Bob", tomorrow, letter="Top secret")
        capsule.add_item(tc.TextItem("Hidden note"))

        self.assertFalse(hasattr(capsule, "items"))
        self.assertFalse(hasattr(capsule, "letter"))
        with self.assertRaises(AttributeError):
            capsule.open_date = tomorrow  # type: ignore[misc]
        with self.assertRaises(AttributeError):
            capsule.is_sealed = True  # type: ignore[misc]
        with self.assertRaises(tc.CapsuleLockedError) as ctx:
            capsule.open()
        self.assertEqual(ctx.exception.days_remaining, 3)

    def test_media_extension_and_missing_file_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            for ext in (".jpg", ".png", ".gif", ".webp", ".JPG"):
                p = tmp_path / f"img{ext}"
                p.write_bytes(b"data")
                item = tc.PhotoItem(p)
                self.assertTrue(item.supports_external_view())

            for ext in (".mp4", ".mov", ".avi", ".mkv", ".webm"):
                v = tmp_path / f"vid{ext}"
                v.write_bytes(b"data")
                item = tc.VideoItem(v)
                self.assertTrue(item.supports_external_view())

            bad_photo = tmp_path / "doc.txt"
            bad_photo.write_text("not a photo", encoding="utf-8")
            with self.assertRaises(ValueError):
                tc.PhotoItem(bad_photo)

            bad_video = tmp_path / "photo.jpg"
            bad_video.write_bytes(b"not a video")
            with self.assertRaises(ValueError):
                tc.VideoItem(bad_video)

            with self.assertRaises(FileNotFoundError):
                tc.PhotoItem(tmp_path / "does_not_exist.jpg")

            with self.assertRaises(FileNotFoundError):
                tc.PhotoItem(tmp_path)  # Directory, not a file


class TestSealLoadAndOpen(unittest.TestCase):
    def test_seal_copies_media_prevents_mutation_and_loads_locked(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src_a = tmp_path / "a"
            src_b = tmp_path / "b"
            src_a.mkdir()
            src_b.mkdir()
            pic1 = src_a / "dup.jpg"
            pic2 = src_b / "dup.jpg"
            vid1 = src_a / "clip.webm"
            pic1.write_bytes(b"pic1-bytes")
            pic2.write_bytes(b"pic2-bytes")
            vid1.write_bytes(b"vid1-bytes")

            open_dt = date.today() + timedelta(days=10)
            capsule = tc.TimeCapsule(
                name="2030 Memories",
                owner="Dana",
                open_date=open_dt,
                recipient="Future Dana",
                letter="Remember to smile.",
            )
            capsule.add_item(tc.TextItem("Note 1", title="First"))
            capsule.add_item(tc.PhotoItem(pic1, caption="First dup"))
            capsule.add_item(tc.PhotoItem(pic2, caption="Second dup"))
            capsule.add_item(tc.VideoItem(vid1))

            dest = tmp_path / "sealed_capsule"
            capsule.seal(dest)
            self.assertTrue(capsule.is_sealed)

            with self.assertRaises(tc.CapsuleAlreadySealedError):
                capsule.add_item(tc.TextItem("Too late"))
            with self.assertRaises(tc.CapsuleAlreadySealedError):
                capsule.seal(tmp_path / "other")

            manifest = json.loads((dest / "capsule.json").read_text(encoding="utf-8"))
            self.assertIn("not encryption", manifest["security_note"].lower())
            self.assertTrue((dest / "media" / "dup.jpg").is_file())
            self.assertTrue((dest / "media" / "dup_1.jpg").is_file())
            self.assertTrue((dest / "media" / "clip.webm").is_file())

            loaded = tc.TimeCapsule.load(dest)
            self.assertTrue(loaded.is_sealed)
            self.assertEqual(loaded.item_count, 4)
            with self.assertRaises(tc.CapsuleLockedError) as locked_err:
                loaded.open()
            self.assertEqual(locked_err.exception.days_remaining, 10)

    def test_open_on_or_after_open_date_and_launch_viewer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            pic = tmp_path / "mem.webp"
            pic.write_bytes(b"webp-data")

            capsule_dir = tmp_path / "ready_capsule"
            media_dir = capsule_dir / "media"
            media_dir.mkdir(parents=True)
            copied = media_dir / "mem.webp"
            copied.write_bytes(b"webp-data")

            past_date = (date.today() - timedelta(days=2)).isoformat()
            manifest = {
                "name": "Past Capsule",
                "owner": "Eve",
                "recipient": "Eve",
                "open_date": past_date,
                "sealed": True,
                "letter": "Happy anniversary!",
                "items": [
                    {
                        "type": "text",
                        "title": "Wish",
                        "message": "Stay curious.",
                        "created_at": "2024-01-01T10:00:00",
                    },
                    {
                        "type": "photo",
                        "original_name": "mem.webp",
                        "relative_path": "media/mem.webp",
                        "caption": "Throwback",
                        "created_at": "2024-01-01T10:05:00",
                    },
                ],
            }
            (capsule_dir / "capsule.json").write_text(
                json.dumps(manifest), encoding="utf-8"
            )

            loaded = tc.TimeCapsule.load(capsule_dir)
            contents = loaded.open()
            self.assertEqual(contents.letter, "Happy anniversary!")
            self.assertEqual(len(contents.items), 2)
            self.assertIn("Stay curious.", contents.items[0].reveal())
            self.assertIn("mem.webp", contents.items[1].reveal())

            with patch.object(tc, "_open_with_default_viewer") as mock_open:
                opened = contents.items[1].open_in_viewer(loaded.capsule_dir)
                self.assertEqual(opened, copied.resolve())
                mock_open.assert_called_once_with(copied.resolve())


class TestCliWorkflow(unittest.TestCase):
    def test_cli_create_then_open_locked_via_db_index_then_quit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            capsule_dir = Path(tmp) / "cli_cap"
            db_path = Path(tmp) / "cli_test.db"
            future_date = (date.today() + timedelta(days=7)).isoformat()
            inputs = [
                "1",  # Create
                "CLI Capsule",  # Name
                "Sam",  # Owner
                "",  # Recipient defaults to Sam
                future_date,  # Open date
                "Hello future Sam!",  # Letter line 1
                ".",  # End letter
                "1",  # Add text
                "Title",  # Optional title
                "A small memory",  # Message
                "4",  # Seal
                str(capsule_dir),  # Destination folder
                "2",  # Open
                "1",  # Pick #1 from SQLite database list
                "3",  # Quit
            ]

            buf = io.StringIO()
            with patch("builtins.input", side_effect=inputs), redirect_stdout(buf):
                tc.main(db_path=db_path)

            output = buf.getvalue()
            self.assertIn("not encryption", output.lower())
            self.assertIn("Capsule sealed successfully", output)
            self.assertIn("Saved capsules in database:", output)
            self.assertIn("LOCKED:", output)
            self.assertIn("7 days left", output)
            self.assertIn("Goodbye!", output)

            db = db_mod.CapsuleDatabase(db_path)
            records = db.list_capsules()
            self.assertEqual(len(records), 1)
            events = db.get_events(records[0].id)
            self.assertEqual(
                [ev.event_type for ev in events],
                ["SEALED", "OPEN_REFUSED"],
            )


class TestDatabase(unittest.TestCase):
    def test_database_registration_events_and_delete(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            db = db_mod.CapsuleDatabase(tmp_path / "capsules.db")
            self.assertTrue(db.db_path.is_file())

            open_dt = date.today() + timedelta(days=4)
            capsule = tc.TimeCapsule("DB Test", "Alex", open_dt, recipient="Maya")
            capsule.add_item(tc.TextItem("Note inside"))
            cap_dir = tmp_path / "cap_one"
            capsule.seal(cap_dir, db=db)

            found = db.get_by_folder(cap_dir)
            self.assertIsNotNone(found)
            assert found is not None
            self.assertEqual(found.name, "DB Test")
            self.assertEqual(found.recipient, "Maya")
            self.assertEqual(found.item_count, 1)
            self.assertTrue(found.is_locked)

            db.log_event(cap_dir, "OPENED", "Test unlock")
            events = db.get_events(found.id)
            self.assertEqual([e.event_type for e in events], ["SEALED", "OPENED"])

            self.assertTrue(db.delete_capsule(found.id))
            self.assertEqual(db.list_capsules(), [])
            self.assertEqual(db.get_events(found.id), [])


class TestVercelWsgiApp(unittest.TestCase):
    def _call_wsgi(
        self, path: str, method: str = "GET"
    ) -> tuple[str, dict[str, str], bytes]:
        captured: dict[str, object] = {}

        def start_response(status: str, headers: list[tuple[str, str]]) -> None:
            captured["status"] = status
            captured["headers"] = {k.lower(): v for k, v in headers}

        body = b"".join(
            web_app.app(
                {
                    "REQUEST_METHOD": method,
                    "PATH_INFO": path,
                    "SERVER_NAME": "localhost",
                    "SERVER_PORT": "8000",
                    "wsgi.url_scheme": "http",
                },
                start_response,
            )
        )
        return (
            str(captured["status"]),
            captured["headers"],  # type: ignore[return-value]
            body,
        )

    def test_serves_index_assets_health_and_blocks_traversal(self) -> None:
        status, headers, body = self._call_wsgi("/")
        self.assertEqual(status, "200 OK")
        self.assertIn("text/html", headers["content-type"])
        self.assertIn(b"ChronoVault", body)

        status, headers, _ = self._call_wsgi("/styles.css")
        self.assertEqual(status, "200 OK")
        self.assertIn("text/css", headers["content-type"])

        status, headers, _ = self._call_wsgi("/app.js")
        self.assertEqual(status, "200 OK")
        self.assertIn("javascript", headers["content-type"])

        status, headers, body = self._call_wsgi("/api/health")
        self.assertEqual(status, "200 OK")
        health_json = json.loads(body.decode("utf-8"))
        self.assertEqual(health_json["status"], "ok")
        self.assertIn("supabase_configured", health_json)

        status, headers, body = self._call_wsgi("/api/config")
        self.assertEqual(status, "200 OK")
        cfg_json = json.loads(body.decode("utf-8"))
        self.assertIn("supabaseUrl", cfg_json)
        self.assertIn("supabasePublishableKey", cfg_json)

        status, _, _ = self._call_wsgi("/../time_capsule.py")
        self.assertTrue(status.startswith("404 "), status)

        status, _, _ = self._call_wsgi("/", method="POST")
        self.assertTrue(status.startswith("405 "), status)

    def test_fallback_bundle_when_docs_dir_absent(self) -> None:
        with patch.object(web_app, "DOCS_DIRS", (Path("__nonexistent_docs__"),)):
            status, headers, body = self._call_wsgi("/")
            self.assertEqual(status, "200 OK")
            self.assertIn("text/html", headers["content-type"])
            self.assertIn(b"ChronoVault", body)

            status, headers, _ = self._call_wsgi("/styles.css")
            self.assertEqual(status, "200 OK")
            self.assertIn("text/css", headers["content-type"])

            status, headers, _ = self._call_wsgi("/app.js")
            self.assertEqual(status, "200 OK")
            self.assertIn("javascript", headers["content-type"])

            status, _, _ = self._call_wsgi("/../time_capsule.py")
            self.assertTrue(status.startswith("404 "), status)


if __name__ == "__main__":
    unittest.main()
