"""
Digital Time Capsule CLI Application.

Note on security:
    The date lock in this program is enforced solely by application logic and
    does NOT encrypt the stored JSON file or media files. Anyone with access
    to the capsule folder on disk can inspect the raw files directly.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Any, ClassVar

from database import CapsuleDatabase, DEFAULT_DB_PATH


DATE_LOCK_NOTICE = (
    "Note: The date lock is enforced by application logic only and is NOT encryption."
)


# ---------------------------------------------------------------------------
# Custom Exceptions
# ---------------------------------------------------------------------------


class TimeCapsuleError(Exception):
    """Base exception for all Time Capsule domain errors."""


class CapsuleLockedError(TimeCapsuleError):
    """Raised when someone tries to open a capsule before its open date."""

    def __init__(self, open_date: date, days_remaining: int) -> None:
        self.open_date = open_date
        self.days_remaining = days_remaining
        unit = "day" if days_remaining == 1 else "days"
        super().__init__(
            f"Capsule is locked until {open_date.isoformat()} "
            f"({days_remaining} {unit} left)."
        )


class CapsuleAlreadySealedError(TimeCapsuleError):
    """Raised when someone tries to modify or re-seal a sealed capsule."""

    def __init__(self, capsule_name: str) -> None:
        self.capsule_name = capsule_name
        super().__init__(
            f"Capsule '{capsule_name}' is already sealed and cannot be modified."
        )


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _open_with_default_viewer(file_path: Path) -> None:
    """Launch a file using the operating system's default viewer."""
    resolved = file_path.resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"Media file not found: {resolved}")

    if sys.platform.startswith("win"):
        os.startfile(str(resolved))  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.run(["open", str(resolved)], check=True)
    else:
        subprocess.run(["xdg-open", str(resolved)], check=True)


def _sanitize_folder_name(name: str) -> str:
    """Create a filesystem-safe folder name from a capsule name."""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", name.strip()).strip("._-")
    return cleaned or "time_capsule"


# ---------------------------------------------------------------------------
# OOP Requirement 3 & 4: Inheritance and Polymorphism (CapsuleItem hierarchy)
# ---------------------------------------------------------------------------


class CapsuleItem(ABC):
    """
    Abstract base class for all items stored in a TimeCapsule.

    OOP Concepts:
        - Inheritance: Base class extended by TextItem and MediaItem.
        - Polymorphism: Subclasses override reveal(), to_dict(), and media hooks
          so TimeCapsule can store, seal, and display items through a uniform
          interface without checking concrete types.
    """

    ITEM_TYPE: ClassVar[str] = ""
    _registry: ClassVar[dict[str, type[CapsuleItem]]] = {}

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        # Register concrete item subclasses by ITEM_TYPE for polymorphic loading.
        if cls.ITEM_TYPE:
            CapsuleItem._registry[cls.ITEM_TYPE] = cls

    def __init__(self, label: str = "", created_at: str | None = None) -> None:
        self._label: str = label.strip()
        self._created_at: str = (
            created_at or datetime.now().isoformat(timespec="seconds")
        )

    @property
    def label(self) -> str:
        """Optional human-readable title or caption for the item."""
        return self._label

    @property
    def created_at(self) -> str:
        """ISO-8601 timestamp recorded when the item was created."""
        return self._created_at

    @abstractmethod
    def reveal(self) -> str:
        """Return a formatted string representation when the capsule opens."""

    @abstractmethod
    def to_dict(self) -> dict[str, Any]:
        """Serialize the item to a JSON-compatible dictionary."""

    def prepare_for_seal(self, media_dir: Path) -> None:
        """
        Prepare the item for sealing (polymorphic hook).

        Text items require no file copying; MediaItem overrides this to copy
        its referenced file into media_dir.
        """
        _ = media_dir

    def supports_external_view(self) -> bool:
        """Whether this item can be launched in an external default viewer."""
        return False

    def open_in_viewer(self, capsule_dir: Path | None = None) -> Path | None:
        """Open the item in an external viewer if supported."""
        _ = capsule_dir
        return None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> CapsuleItem:
        """Polymorphically reconstruct an item from its serialized dictionary."""
        item_type = data.get("type")
        if not isinstance(item_type, str) or item_type not in cls._registry:
            raise ValueError(f"Unsupported capsule item type: {item_type!r}")
        target_cls = cls._registry[item_type]
        return target_cls._from_serialized(data)

    @classmethod
    @abstractmethod
    def _from_serialized(cls, data: dict[str, Any]) -> CapsuleItem:
        """Construct an instance of a concrete subclass from stored JSON data."""


class TextItem(CapsuleItem):
    """
    A text message stored inside a TimeCapsule.

    OOP Concepts:
        - Inheritance: Directly extends CapsuleItem.
        - Polymorphism: Overrides reveal() and to_dict().
    """

    ITEM_TYPE: ClassVar[str] = "text"

    def __init__(
        self,
        message: str,
        title: str = "",
        created_at: str | None = None,
    ) -> None:
        if not isinstance(message, str) or not message.strip():
            raise ValueError("Text message cannot be empty.")
        super().__init__(label=title, created_at=created_at)
        self._message: str = message.strip()

    @property
    def message(self) -> str:
        return self._message

    def reveal(self) -> str:
        header = f"[Text] {self._label}" if self._label else "[Text Message]"
        return f"{header} (added {self._created_at})\n    {self._message}"

    def to_dict(self) -> dict[str, Any]:
        return {
            "type": self.ITEM_TYPE,
            "title": self._label,
            "message": self._message,
            "created_at": self._created_at,
        }

    @classmethod
    def _from_serialized(cls, data: dict[str, Any]) -> TextItem:
        message = data.get("message")
        title = data.get("title", "")
        created_at = data.get("created_at")
        if not isinstance(message, str):
            raise ValueError("Invalid text item: missing 'message'.")
        if not isinstance(title, str):
            raise ValueError("Invalid text item: 'title' must be a string.")
        return cls(
            message=message,
            title=title,
            created_at=created_at if isinstance(created_at, str) else None,
        )


class MediaItem(CapsuleItem, ABC):
    """
    Abstract intermediate class for file-based media items (photos and videos).

    OOP Concepts:
        - Inheritance: Extends CapsuleItem and serves as parent of PhotoItem
          and VideoItem.
        - Polymorphism: Overrides prepare_for_seal(), supports_external_view(),
          and open_in_viewer() for all media subclasses.
    """

    SUPPORTED_EXTENSIONS: ClassVar[tuple[str, ...]] = ()
    MEDIA_LABEL: ClassVar[str] = "Media"

    def __init__(
        self,
        file_path: str | Path,
        caption: str = "",
        created_at: str | None = None,
        *,
        _stored_relative_path: str | None = None,
        _original_name: str | None = None,
    ) -> None:
        super().__init__(label=caption, created_at=created_at)
        self._source_path: Path | None = None
        self._relative_path: str | None = _stored_relative_path

        if _stored_relative_path is not None:
            rel_path = Path(_stored_relative_path)
            self._validate_extension(rel_path)
            self._original_name: str = _original_name or rel_path.name
        else:
            candidate = Path(file_path).expanduser()
            if not str(file_path).strip() or not candidate.is_file():
                raise FileNotFoundError(f"File does not exist: {file_path}")
            self._validate_extension(candidate)
            self._source_path = candidate.resolve()
            self._original_name = candidate.name

    @classmethod
    def _validate_extension(cls, path: Path) -> None:
        ext = path.suffix.lower()
        if ext not in cls.SUPPORTED_EXTENSIONS:
            supported = ", ".join(cls.SUPPORTED_EXTENSIONS)
            raise ValueError(
                f"Unsupported {cls.MEDIA_LABEL.lower()} format '{ext or '(none)'}'. "
                f"Supported formats: {supported}"
            )

    @property
    def original_name(self) -> str:
        return self._original_name

    @property
    def relative_path(self) -> str | None:
        return self._relative_path

    def prepare_for_seal(self, media_dir: Path) -> None:
        """Copy the media file into the capsule's media subfolder."""
        if self._relative_path is not None:
            return
        if self._source_path is None or not self._source_path.is_file():
            raise FileNotFoundError(
                f"Source media file is missing: {self._source_path}"
            )

        media_dir.mkdir(parents=True, exist_ok=True)
        dest = media_dir / self._source_path.name
        counter = 1
        while dest.exists():
            dest = media_dir / (
                f"{self._source_path.stem}_{counter}{self._source_path.suffix}"
            )
            counter += 1

        shutil.copy2(self._source_path, dest)
        self._relative_path = f"media/{dest.name}"

    def supports_external_view(self) -> bool:
        return True

    def resolve_media_path(self, capsule_dir: Path | None = None) -> Path:
        """Resolve the current on-disk path of this media item."""
        if self._relative_path is not None and capsule_dir is not None:
            return (capsule_dir / self._relative_path).resolve()
        if self._source_path is not None:
            return self._source_path
        raise FileNotFoundError(
            f"Cannot locate media file for '{self._original_name}'."
        )

    def open_in_viewer(self, capsule_dir: Path | None = None) -> Path | None:
        target = self.resolve_media_path(capsule_dir)
        _open_with_default_viewer(target)
        return target

    def _base_media_dict(self) -> dict[str, Any]:
        return {
            "type": self.ITEM_TYPE,
            "original_name": self._original_name,
            "relative_path": self._relative_path,
            "caption": self._label,
            "created_at": self._created_at,
        }

    def _format_media_reveal(self) -> str:
        caption_part = f" - \"{self._label}\"" if self._label else ""
        location = self._relative_path or str(self._source_path)
        return (
            f"[{self.MEDIA_LABEL}] {self._original_name}{caption_part} "
            f"(added {self._created_at})\n    File: {location}"
        )

    @classmethod
    def _from_serialized(cls, data: dict[str, Any]) -> MediaItem:
        rel_path = data.get("relative_path")
        original_name = data.get("original_name")
        caption = data.get("caption", "")
        created_at = data.get("created_at")

        if not isinstance(rel_path, str) or not rel_path.strip():
            raise ValueError(
                f"Invalid {cls.MEDIA_LABEL.lower()} item: missing 'relative_path'."
            )
        if not isinstance(caption, str):
            raise ValueError(
                f"Invalid {cls.MEDIA_LABEL.lower()} item: 'caption' must be a string."
            )

        return cls(
            file_path=rel_path,
            caption=caption,
            created_at=created_at if isinstance(created_at, str) else None,
            _stored_relative_path=rel_path,
            _original_name=original_name if isinstance(original_name, str) else None,
        )


class PhotoItem(MediaItem):
    """
    A photo item stored inside a TimeCapsule.

    OOP Concepts:
        - Inheritance: Extends MediaItem -> CapsuleItem.
        - Polymorphism: Overrides reveal() and to_dict().
    """

    ITEM_TYPE: ClassVar[str] = "photo"
    MEDIA_LABEL: ClassVar[str] = "Photo"
    SUPPORTED_EXTENSIONS: ClassVar[tuple[str, ...]] = (
        ".jpg",
        ".png",
        ".gif",
        ".webp",
    )

    def reveal(self) -> str:
        return self._format_media_reveal()

    def to_dict(self) -> dict[str, Any]:
        return self._base_media_dict()


class VideoItem(MediaItem):
    """
    A video item stored inside a TimeCapsule.

    OOP Concepts:
        - Inheritance: Extends MediaItem -> CapsuleItem.
        - Polymorphism: Overrides reveal() and to_dict().
    """

    ITEM_TYPE: ClassVar[str] = "video"
    MEDIA_LABEL: ClassVar[str] = "Video"
    SUPPORTED_EXTENSIONS: ClassVar[tuple[str, ...]] = (
        ".mp4",
        ".mov",
        ".avi",
        ".mkv",
        ".webm",
    )

    def reveal(self) -> str:
        return self._format_media_reveal()

    def to_dict(self) -> dict[str, Any]:
        return self._base_media_dict()


# ---------------------------------------------------------------------------
# OOP Requirement 1 & 2: Classes/Objects and Encapsulation (TimeCapsule)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class UnlockedCapsuleContents:
    """Read-only snapshot returned when a TimeCapsule is successfully opened."""

    letter: str
    items: tuple[CapsuleItem, ...]


class TimeCapsule:
    """
    Represents a digital Time Capsule containing messages, photos, and videos.

    OOP Concepts:
        - Class & Object: Encapsulates metadata, lifecycle, and items.
        - Encapsulation: __items, __open_date, __sealed, and __letter are private.
          Access is strictly mediated via read-only properties and controlled
          methods (add_item, seal, open), keeping contents hidden until open_date.
        - Polymorphism: Interacts with every item exclusively as a CapsuleItem.
    """

    MANIFEST_FILENAME: ClassVar[str] = "capsule.json"

    def __init__(
        self,
        name: str,
        owner: str,
        open_date: date,
        recipient: str | None = None,
        letter: str = "",
        *,
        _allow_non_future_date: bool = False,
        _sealed: bool = False,
        _capsule_dir: Path | None = None,
    ) -> None:
        if not isinstance(name, str) or not name.strip():
            raise ValueError("Capsule name cannot be empty.")
        if not isinstance(owner, str) or not owner.strip():
            raise ValueError("Owner name cannot be empty.")
        if not isinstance(open_date, date) or isinstance(open_date, datetime):
            raise TypeError("open_date must be a datetime.date instance.")
        if not _allow_non_future_date and open_date <= date.today():
            raise ValueError(
                f"Open date ({open_date.isoformat()}) must be in the future."
            )

        clean_owner = owner.strip()
        clean_recipient = (
            recipient.strip()
            if isinstance(recipient, str) and recipient.strip()
            else clean_owner
        )

        self.__name: str = name.strip()
        self.__owner: str = clean_owner
        self.__recipient: str = clean_recipient
        self.__open_date: date = open_date  # Private open date
        self.__letter: str = letter.strip() if isinstance(letter, str) else ""
        self.__items: list[CapsuleItem] = []  # Private item list
        self.__sealed: bool = _sealed  # Private sealed flag
        self.__capsule_dir: Path | None = _capsule_dir

    # -- Read-only properties (Encapsulation) --

    @property
    def name(self) -> str:
        return self.__name

    @property
    def owner(self) -> str:
        return self.__owner

    @property
    def recipient(self) -> str:
        return self.__recipient

    @property
    def open_date(self) -> date:
        """Read-only access to the scheduled open date."""
        return self.__open_date

    @property
    def is_sealed(self) -> bool:
        """Read-only access to whether the capsule has been sealed."""
        return self.__sealed

    @property
    def is_locked(self) -> bool:
        """True if today's date is strictly before the capsule's open date."""
        return date.today() < self.__open_date

    @property
    def days_until_open(self) -> int:
        """Number of days left until the open date (0 if already openable)."""
        return max(0, (self.__open_date - date.today()).days)

    @property
    def item_count(self) -> int:
        """Number of items stored in the capsule (does not expose contents)."""
        return len(self.__items)

    @property
    def capsule_dir(self) -> Path | None:
        return self.__capsule_dir

    # -- Controlled state-changing and access methods --

    def add_item(self, item: CapsuleItem) -> None:
        """Add any CapsuleItem to the capsule before it is sealed."""
        if self.__sealed:
            raise CapsuleAlreadySealedError(self.__name)
        if not isinstance(item, CapsuleItem):
            raise TypeError("Only CapsuleItem objects can be added to a TimeCapsule.")
        self.__items.append(item)

    def seal(
        self,
        folder_path: str | Path,
        db: CapsuleDatabase | None = None,
    ) -> Path:
        """
        Seal the capsule to disk as JSON plus a 'media' subfolder.

        Once sealed, no further items can be added. Optionally registers
        capsule metadata in the SQLite database index.
        """
        if self.__sealed:
            raise CapsuleAlreadySealedError(self.__name)

        target_dir = Path(folder_path).expanduser()
        manifest_path = target_dir / self.MANIFEST_FILENAME
        if manifest_path.exists():
            raise FileExistsError(
                f"A sealed capsule already exists at '{manifest_path}'."
            )

        target_dir.mkdir(parents=True, exist_ok=True)
        media_dir = target_dir / "media"

        # Polymorphism: prepare every item through the same CapsuleItem interface.
        for item in self.__items:
            item.prepare_for_seal(media_dir)

        payload = {
            "name": self.__name,
            "owner": self.__owner,
            "recipient": self.__recipient,
            "open_date": self.__open_date.isoformat(),
            "sealed": True,
            "security_note": DATE_LOCK_NOTICE,
            "letter": self.__letter,
            "items": [item.to_dict() for item in self.__items],
        }

        manifest_path.write_text(
            json.dumps(payload, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )

        self.__sealed = True
        self.__capsule_dir = target_dir.resolve()
        if db is not None:
            db.register_capsule(
                name=self.__name,
                owner=self.__owner,
                recipient=self.__recipient,
                open_date=self.__open_date,
                folder_path=self.__capsule_dir,
                item_count=len(self.__items),
            )
        return self.__capsule_dir

    def open(self) -> UnlockedCapsuleContents:
        """
        Open the capsule if today is on or after the open date.

        Raises CapsuleLockedError if accessed before the open date.
        """
        if self.is_locked:
            raise CapsuleLockedError(self.__open_date, self.days_until_open)
        return UnlockedCapsuleContents(
            letter=self.__letter,
            items=tuple(self.__items),
        )

    @classmethod
    def load(cls, folder_path: str | Path) -> TimeCapsule:
        """Load a previously sealed TimeCapsule from its folder."""
        capsule_dir = Path(folder_path).expanduser()
        if not capsule_dir.is_dir():
            raise FileNotFoundError(f"Capsule folder not found: {capsule_dir}")

        manifest_path = capsule_dir / cls.MANIFEST_FILENAME
        if not manifest_path.is_file():
            raise FileNotFoundError(
                f"No '{cls.MANIFEST_FILENAME}' found inside '{capsule_dir}'."
            )

        try:
            raw_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise ValueError(f"Corrupted capsule JSON: {exc}") from exc

        if not isinstance(raw_data, dict):
            raise ValueError("Invalid capsule manifest structure.")

        try:
            open_date = date.fromisoformat(str(raw_data["open_date"]))
        except (KeyError, ValueError) as exc:
            raise ValueError("Invalid or missing 'open_date' in capsule.") from exc

        capsule = cls(
            name=str(raw_data.get("name", "")),
            owner=str(raw_data.get("owner", "")),
            open_date=open_date,
            recipient=raw_data.get("recipient"),
            letter=raw_data.get("letter", "") or "",
            _allow_non_future_date=True,
            _sealed=False,
            _capsule_dir=capsule_dir.resolve(),
        )

        items_data = raw_data.get("items", [])
        if not isinstance(items_data, list):
            raise ValueError("Invalid 'items' field in capsule manifest.")

        for entry in items_data:
            if not isinstance(entry, dict):
                raise ValueError("Each item entry in capsule manifest must be an object.")
            capsule.add_item(CapsuleItem.from_dict(entry))

        capsule.__sealed = bool(raw_data.get("sealed", True))
        return capsule


# ---------------------------------------------------------------------------
# Command-Line Interface
# ---------------------------------------------------------------------------


def _prompt_non_empty(prompt_text: str) -> str:
    while True:
        value = input(prompt_text).strip()
        if value:
            return value
        print("Input cannot be empty. Please try again.")


def _prompt_future_date(prompt_text: str) -> date:
    while True:
        raw = input(prompt_text).strip()
        try:
            parsed = date.fromisoformat(raw)
        except ValueError:
            print("Invalid date format. Please use YYYY-MM-DD (e.g., 2027-01-01).")
            continue
        if parsed <= date.today():
            print(
                f"Open date must be after today ({date.today().isoformat()}). "
                "Please choose a future date."
            )
            continue
        return parsed


def _prompt_letter() -> str:
    print(
        "Optional letter to the future "
        "(enter lines below; enter a single '.' on a line to finish, "
        "or press Enter immediately to skip):"
    )
    first_line = input("> ")
    if first_line == "" or first_line.strip() == ".":
        return ""
    lines = [first_line]
    while True:
        line = input("> ")
        if line.strip() == ".":
            break
        lines.append(line)
    return "\n".join(lines).strip()


def _clean_path_input(raw: str) -> str:
    cleaned = raw.strip()
    if len(cleaned) >= 2 and (
        (cleaned[0] == '"' and cleaned[-1] == '"')
        or (cleaned[0] == "'" and cleaned[-1] == "'")
    ):
        cleaned = cleaned[1:-1].strip()
    return cleaned


def _handle_create_capsule(db: CapsuleDatabase | None = None) -> None:
    print("\n--- Create a New Time Capsule ---")
    name = _prompt_non_empty("Capsule name: ")
    owner = _prompt_non_empty("Owner name: ")
    recipient_input = input(f"Recipient name (press Enter for '{owner}'): ").strip()
    recipient = recipient_input or owner
    open_date = _prompt_future_date("Open date (YYYY-MM-DD): ")
    letter = _prompt_letter()

    try:
        capsule = TimeCapsule(
            name=name,
            owner=owner,
            open_date=open_date,
            recipient=recipient,
            letter=letter,
        )
    except (ValueError, TypeError) as exc:
        print(f"Could not create capsule: {exc}")
        return

    while True:
        print(
            f"\nCapsule '{capsule.name}' | Items queued: {capsule.item_count} | "
            f"Opens: {capsule.open_date.isoformat()}"
        )
        print("  1. Add text message")
        print("  2. Add photo (.jpg, .png, .gif, .webp)")
        print("  3. Add video (.mp4, .mov, .avi, .mkv, .webm)")
        print("  4. Seal capsule to folder")
        print("  5. Cancel (discard unsealed capsule)")

        choice = input("Choose an action (1-5): ").strip()

        if choice == "1":
            title = input("Optional title: ").strip()
            message = _prompt_non_empty("Message text: ")
            try:
                capsule.add_item(TextItem(message=message, title=title))
                print("Text message added.")
            except (ValueError, CapsuleAlreadySealedError) as exc:
                print(f"Error: {exc}")

        elif choice == "2":
            raw_path = _clean_path_input(input("Photo file path: "))
            caption = input("Optional caption: ").strip()
            try:
                capsule.add_item(PhotoItem(file_path=raw_path, caption=caption))
                print("Photo added.")
            except (FileNotFoundError, ValueError, CapsuleAlreadySealedError) as exc:
                print(f"Error: {exc}")

        elif choice == "3":
            raw_path = _clean_path_input(input("Video file path: "))
            caption = input("Optional caption: ").strip()
            try:
                capsule.add_item(VideoItem(file_path=raw_path, caption=caption))
                print("Video added.")
            except (FileNotFoundError, ValueError, CapsuleAlreadySealedError) as exc:
                print(f"Error: {exc}")

        elif choice == "4":
            default_folder = Path("capsules") / _sanitize_folder_name(capsule.name)
            raw_folder = _clean_path_input(
                input(f"Destination folder (press Enter for '{default_folder}'): ")
            )
            target_folder = Path(raw_folder) if raw_folder else default_folder
            try:
                sealed_path = capsule.seal(target_folder, db=db)
                print(f"\nCapsule sealed successfully at: {sealed_path}")
                print(DATE_LOCK_NOTICE)
                return
            except (CapsuleAlreadySealedError, FileExistsError, OSError, FileNotFoundError) as exc:
                print(f"Failed to seal capsule: {exc}")

        elif choice == "5":
            print("Creation cancelled. Nothing was saved.")
            return

        else:
            print("Invalid selection. Please enter a number from 1 to 5.")


def _handle_open_capsule(db: CapsuleDatabase | None = None) -> None:
    print("\n--- Open a Time Capsule ---")
    records = db.list_capsules() if db is not None else []
    if records:
        print("Saved capsules in database:")
        for idx, rec in enumerate(records, start=1):
            status = (
                f"LOCKED ({rec.days_until_open}d left)"
                if rec.is_locked
                else "READY TO OPEN"
            )
            print(
                f"  {idx}. {rec.name} | To: {rec.recipient} | "
                f"Opens: {rec.open_date.isoformat()} | {status}\n"
                f"     Folder: {rec.folder_path}"
            )
        selection = _clean_path_input(
            input("Enter capsule number or folder path: ")
        )
    else:
        selection = _clean_path_input(input("Path to capsule folder: "))

    if not selection:
        print("No folder path provided.")
        return

    if records and selection.isdigit():
        idx = int(selection)
        if not 1 <= idx <= len(records):
            print(f"Please choose a number between 1 and {len(records)}.")
            return
        raw_folder = str(records[idx - 1].folder_path)
    else:
        raw_folder = selection

    try:
        capsule = TimeCapsule.load(raw_folder)
    except (FileNotFoundError, ValueError, OSError) as exc:
        print(f"Could not load capsule: {exc}")
        return

    print(f"\nCapsule : {capsule.name}")
    print(f"Owner   : {capsule.owner}")
    print(f"To      : {capsule.recipient}")
    print(f"Opens   : {capsule.open_date.isoformat()}")

    try:
        contents = capsule.open()
    except CapsuleLockedError as exc:
        if db is not None and capsule.capsule_dir is not None:
            db.log_event(capsule.capsule_dir, "OPEN_REFUSED", str(exc))
        print(f"\nLOCKED: {exc}")
        return

    if db is not None and capsule.capsule_dir is not None:
        db.log_event(capsule.capsule_dir, "OPENED", "Capsule opened.")

    print("\n=== Capsule Opened ===")
    print("\nLetter to the Future:")
    print(contents.letter if contents.letter else "(No letter included.)")

    print(f"\nItems ({len(contents.items)}):")
    if not contents.items:
        print("  (This capsule contains no items.)")
        return

    for idx, item in enumerate(contents.items, start=1):
        # Polymorphism: call reveal() on every item regardless of concrete type.
        print(f"  {idx}. {item.reveal()}")

    has_viewable = any(item.supports_external_view() for item in contents.items)
    if not has_viewable:
        return

    while True:
        selection = input(
            "\nEnter an item number to open in default viewer (or press Enter to return): "
        ).strip()
        if not selection:
            return
        if not selection.isdigit():
            print("Please enter a valid item number.")
            continue

        index = int(selection)
        if not 1 <= index <= len(contents.items):
            print(f"Please choose a number between 1 and {len(contents.items)}.")
            continue

        chosen_item = contents.items[index - 1]
        if not chosen_item.supports_external_view():
            print("That item is text and is already displayed above.")
            continue

        try:
            opened_path = chosen_item.open_in_viewer(capsule.capsule_dir)
            print(f"Opened in default viewer: {opened_path}")
        except (FileNotFoundError, OSError, subprocess.SubprocessError) as exc:
            print(f"Could not open media file: {exc}")


def main(db_path: str | Path = DEFAULT_DB_PATH) -> None:
    """Run the interactive Time Capsule command-line menu."""
    db = CapsuleDatabase(db_path)
    print("========================================")
    print("         Digital Time Capsule           ")
    print("========================================")
    print(DATE_LOCK_NOTICE)

    try:
        while True:
            print("\nMain Menu:")
            print("  1. Create a capsule")
            print("  2. Open a capsule")
            print("  3. Quit")
            choice = input("Select an option (Create / Open / Quit): ").strip().lower()

            if choice in {"1", "c", "create"}:
                _handle_create_capsule(db)
            elif choice in {"2", "o", "open"}:
                _handle_open_capsule(db)
            elif choice in {"3", "q", "quit", "exit"}:
                print("Goodbye!")
                break
            else:
                print("Invalid option. Please choose Create, Open, or Quit.")
    except (KeyboardInterrupt, EOFError):
        print("\nExiting Digital Time Capsule. Goodbye!")


if __name__ == "__main__":
    main()
