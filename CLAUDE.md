# AliClip

Chrome extension (`extension/`) plus a Mac helper (`helper/aliclip_host.py`, Chrome native messaging) that saves videos, transcripts and vertical social clips.

- **"Set up AliClip"** (or install, get started): follow [SETUP.md](SETUP.md) step by step.
- After changing `helper/aliclip_host.py`, run `bash install.sh --core-only` to copy it into place.
- After changing `extension/`, tell the user to click the reload icon on AliClip at `chrome://extensions`. Never tell them to Remove it.
- Feature names in the popup and docs: **Download video**, **Transcripts** (button: Extract transcript), **Social clips** (button: Social clip).
- Never send the user's cookies, logins or personal data anywhere.
