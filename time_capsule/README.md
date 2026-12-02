# Digital Time Capsule

This project includes both:
1. **Web Application (`docs/`)** — A zero-build static web app (**ChronoVault**) ready to deploy directly to **GitHub Pages**, storing capsules, text messages, photos, and videos locally in browser IndexedDB with `.json` export/import.
2. **Python CLI Application (`time_capsule.py` + `database.py`)** — A Python standard-library CLI with SQLite indexing.

> **Security Note:** The date lock is enforced solely by application logic and is **not encryption**. Anyone with access to the sealed capsule folder, `capsule.json`, or browser storage can inspect the raw data directly.

## Web Application & Deploying on GitHub Pages

### Live Static Site (`docs/`)
- [docs/index.html](docs/index.html), [docs/styles.css](docs/styles.css), [docs/app.js](docs/app.js)
- Uses IndexedDB (`chrono_vault_db`) for persistent storage of capsules, binary photo/video blobs, and audit events (`SEALED`, `OPEN_REFUSED`, `OPENED`).
- Supports exporting sealed capsules as self-contained `.json` bundles and importing `.json` capsules.

### Preview Locally
```powershell
python -m http.server 8080 --directory docs
```
Then open `http://localhost:8080`.

### Deploy Directly on GitHub
1. Push this repository to GitHub (on the `main` or `master` branch):
   ```powershell
   git add .
   git commit -m "Add ChronoVault web app for GitHub Pages"
   git branch -M main
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
2. On GitHub, open **Settings → Pages**:
   - **Option A (GitHub Actions — included):** Set **Source** to **GitHub Actions**. The workflow in `.github/workflows/deploy-pages.yml` automatically deploys `docs/` on every push to `main`/`master`.
   - **Option B (Branch deploy):** Set **Source** to **Deploy from a branch**, select `main` and `/docs`.

### Deploy on Vercel (from GitHub)
- Includes `app.py` (standard-library WSGI entrypoint), `pyproject.toml` (`[tool.vercel] entrypoint = "app:app"`), and `vercel.json` routing requests to `app.py` to serve `docs/`.
- Import the GitHub repository into Vercel and deploy with zero extra configuration or dependencies.

## Python CLI Requirements

- Python 3.10+ (uses only the Python standard library; no external packages required)

## Running the Application

```powershell
python time_capsule.py
```

### Menu Options

1. **Create a capsule**: Set capsule name, owner, recipient (defaults to owner), a future open date (`YYYY-MM-DD`), and an optional letter to the future. Queue text messages, photos (`.jpg`, `.png`, `.gif`, `.webp`), and videos (`.mp4`, `.mov`, `.avi`, `.mkv`, `.webm`), then seal the capsule to a folder (`capsule.json` + `media/`) and register its metadata in `time_capsule.db`.
2. **Open a capsule**: Select a capsule listed from the SQLite database or enter a folder path directly. Before the open date, access is refused with the number of days remaining. On or after the open date, the letter and all items are revealed, with an option to open photos/videos in your OS default viewer.
3. **Quit**: Exit the application.

## Database (`database.py` / `time_capsule.db`)

- Uses Python's built-in `sqlite3` library.
- `capsules` table stores sealed capsule metadata (`name`, `owner`, `recipient`, `open_date`, `folder_path`, `item_count`, `sealed_at`) without storing private letters or item contents.
- `capsule_events` table logs lifecycle events (`SEALED`, `OPEN_REFUSED`, `OPENED`) linked by foreign key (`ON DELETE CASCADE`).

## OOP Structure

- **Encapsulation**: `TimeCapsule` keeps `__items`, `__open_date`, `__sealed`, and `__letter` private, exposing read-only properties and controlled methods (`add_item`, `seal`, `open`, `load`).
- **Inheritance**: `CapsuleItem` (`ABC`) → `TextItem` and `MediaItem` (`ABC`) → `PhotoItem` and `VideoItem`.
- **Polymorphism**: Subclasses override `reveal()` and `to_dict()` (plus `MediaItem` overrides for media sealing and viewer launch), allowing `TimeCapsule` to handle all items uniformly without type checking.
- **Custom Exceptions**: `CapsuleLockedError` and `CapsuleAlreadySealedError`.

## Running Tests

```powershell
python -m unittest discover -v
```
