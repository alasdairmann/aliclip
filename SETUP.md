# Setting up AliClip (instructions for Claude Code)

Follow these steps when the user asks to set up AliClip. Run commands from this folder. Keep messages to the user short and plain.

1. **Check the Mac.**
   - `uname` must print `Darwin`. If not, tell the user AliClip only works on macOS and stop.
   - Homebrew: `ls /opt/homebrew/bin/brew /usr/local/bin/brew`. If neither exists, tell the user to install it from https://brew.sh (it asks for their Mac login password, so they run it themselves in Terminal; tell them that's the only password needed and it's for Homebrew, not AliClip), then continue.
   - Chrome: `ls -d "/Applications/Google Chrome.app" ~/Applications/"Google Chrome.app"`. If missing, ask them to install Chrome first.

2. **Install the core** (Download video, sections, MP3):
   ```bash
   bash install.sh --core-only
   ```
   It installs python, ffmpeg and yt-dlp with Homebrew if they're missing, copies the helper to `~/Library/Application Support/AliClip/` and registers it with Chrome.

3. **Ask about the optional features.** Say plainly that they're optional and AliClip works without them. Read the sizes from `python3 helper/aliclip_host.py --status` (`downloadMB`, `diskMB`), then ask in one question:
   - **Transcripts**: speech-to-text on their Mac with a free, open-source model (NVIDIA Parakeet). About 510 MB to download, about 715 MB on disk.
   - **Social clips**: vertical 1080×1920 videos with a title and captions. Needs Transcripts, plus about 12 MB to download (65 MB on disk).
   They can also skip both and install later from the popup.

4. **Install what they chose:**
   ```bash
   bash install.sh --transcribe
   ```
   or, for both:
   ```bash
   bash install.sh --social
   ```
   The model download takes a few minutes. Run it in the background and tell them it's working.

5. **Skip the API key.** Don't bring up the Anthropic API key or the `security` command during setup: Write with Claude and Generate tweet are optional extras, and the popup explains them if the user clicks one. Only if the user asks for them, give them the command from the README to run in their own Terminal, and say that when it shows `password data for new item` they paste the API key, not their Mac password. Never ask for the key or handle it yourself.

6. **Load the extension in Chrome.** Tell the user, step by step:
   1. Open `chrome://extensions` (type it in the address bar).
   2. Turn on **Developer mode** (top right).
   3. Click **Load unpacked** and pick the `extension` folder inside this folder (give them the full path: run `pwd` and add `/extension`).
   4. Click the puzzle-piece icon in Chrome's toolbar and pin **AliClip**.
   5. Reload any tab that already has a video open, press play, and click the AliClip icon.

7. **Finish** with a two-line summary: what's installed, and that files save to `~/Downloads`.

Never ask for or handle the user's passwords, cookies or site logins. AliClip doesn't need them.
