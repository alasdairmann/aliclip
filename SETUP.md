# Setting up AliClip (instructions for Claude Code)

Follow these steps when the user asks to set up AliClip. Run commands from this folder. Keep messages to the user short and plain.

1. **Check the Mac.**
   - `uname` must print `Darwin`. If not, tell the user AliClip only works on macOS and stop.
   - Homebrew: `ls /opt/homebrew/bin/brew /usr/local/bin/brew`. If neither exists, tell the user to install it from https://brew.sh (it asks for their Mac password, so they run it themselves in Terminal), then continue.
   - Chrome: `ls -d "/Applications/Google Chrome.app" ~/Applications/"Google Chrome.app"`. If missing, ask them to install Chrome first.

2. **Install the core** (Download video, sections, MP3):
   ```bash
   bash install.sh --core-only
   ```
   It installs python, ffmpeg and yt-dlp with Homebrew if they're missing, copies the helper to `~/Library/Application Support/AliClip/` and registers it with Chrome.

3. **Ask about the optional features.** Read the sizes from `python3 helper/aliclip_host.py --status` (`downloadMB`, `diskMB`), then ask in one question:
   - **Transcripts**: speech-to-text on their Mac with a free, open-source model (NVIDIA Parakeet). About 510 MB to download, about 715 MB on disk.
   - **Social clips**: vertical 1080×1920 videos with a title and captions. Needs Transcripts, plus about 12 MB to download (65 MB on disk). The optional "Write with Claude" title button also needs their own Anthropic API key.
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

5. **Write with Claude (only if they chose Social clips).** Titles start as the video's own title. The optional **Write with Claude** button needs their own Anthropic API key in the macOS Keychain. Don't ask for the key or handle it yourself: if they want it, give them this command to run in their own Terminal (it asks for the key and stores it in the Keychain):
   ```bash
   security add-generic-password -U -a "$USER" -s "AliClip Anthropic API key" -w
   ```

6. **Load the extension in Chrome.** Tell the user, step by step:
   1. Open `chrome://extensions` (type it in the address bar).
   2. Turn on **Developer mode** (top right).
   3. Click **Load unpacked** and pick the `extension` folder inside this folder (give them the full path: run `pwd` and add `/extension`).
   4. Click the puzzle-piece icon in Chrome's toolbar and pin **AliClip**.
   5. Reload any tab that already has a video open, press play, and click the AliClip icon.

7. **Finish** with a two-line summary: what's installed, and that files save to `~/Downloads/AliClip`.

Never ask for or handle the user's passwords, cookies or site logins. AliClip doesn't need them.
