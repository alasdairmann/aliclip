# AliClip

A Chrome extension for Mac that saves the video playing in your tab, or just a section of it, as an MP4 or MP3. It can also give you the video's transcript, and turn a short section into a vertical video for TikTok, Reels and Shorts with a title and captions.

Everything runs on your Mac. AliClip doesn't have an account, a server or a subscription, and it never sends your logins or cookies anywhere.

## What it does

- **Download video**: saves the whole video, or only the part between two times you type (like `41:10` to `42:10`). Pick the quality, or MP3 for audio only. Works on YouTube and on most sites that play ordinary video streams.
- **Transcripts** (optional): **Extract transcript** gives you the text of the whole video or your section, one sentence per line with timestamps. Copy it or save it as a `.txt`. It uses the video's own captions when there are any; otherwise it turns the speech into text on your Mac.
- **Social clips** (optional): **Social clip** turns up to 3 minutes into a 1080×1920 video: the picture in the middle, a title bubble above it, word-by-word captions below it.

Files save to `~/Downloads/`.

## What's required and what's optional

**Required** (small): a Mac, Google Chrome, [Homebrew](https://brew.sh), and the AliClip core. That's all you need to download videos and sections.

**Optional**, skip any of these and the rest still works:

- **Transcripts**: about 715 MB.
- **Social clips**: about 65 MB more (needs Transcripts).
- **Write with Claude / Generate tweet**: needs your own Anthropic API key. Without one you just type the title and tweet yourself.

In the popup, an optional feature that isn't set up shows **Optional · not installed** and a dashed button. Click it to see what it needs, or ignore it.

### About passwords

AliClip never needs your passwords or logins. Terminal may ask for a password in only two places:

- **Installing Homebrew** asks for your Mac login password once. That's Homebrew, which is required.
- **The optional API key command** shows `password data for new item`. That's where you paste the Anthropic API key, not a password. If you don't have a key, press **Control-C** to back out; nothing breaks.

| Feature | Download | On disk | What it installs |
|---|---|---|---|
| Core: Download video, sections, MP3 | small | small | the helper, plus python, ffmpeg and yt-dlp from Homebrew if missing |
| Transcripts | about 510 MB | about 715 MB | NVIDIA's open-source Parakeet speech-to-text model (from the [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) release) and its Python packages |
| Social clips | about 12 MB more | about 65 MB more | Pillow (image library) for the title and captions, and Anthropic's Python library for Write with Claude. Needs Transcripts |

You don't have to decide up front. If you click **Extract transcript** or **Social clip** without that feature installed, the popup tells you what it needs and offers to install it.

## Set up with Claude Code

If you have [Claude Code](https://claude.com/claude-code):

1. Download this repository (green **Code** button, then **Download ZIP**, and unzip it), or `git clone` it.
2. Open the folder in Claude Code and say **"set up AliClip"**.

Claude checks your Mac, installs the core, asks whether you want Transcripts and Social clips, and walks you through adding the extension to Chrome.

## Set up by hand

1. In Terminal, go to the AliClip folder and run:
   ```bash
   bash install.sh
   ```
   It installs the core, then asks whether you want the optional Transcripts and Social clips (with their sizes). Answer **n** to skip; you can add them later from the popup. To choose up front: `bash install.sh --transcribe`, `bash install.sh --social` (includes Transcripts) or `bash install.sh --core-only`.
2. In Chrome, open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked** and pick the `extension` folder inside AliClip.
3. Click the puzzle-piece icon in Chrome's toolbar and pin AliClip.

Keep the AliClip folder where it is after loading it: Chrome runs the extension from there.

## Using it

1. Open a page with a video and press play. (Tabs that were open before you installed AliClip need one reload.)
2. Click the AliClip icon.
3. To save part of the video, type **From** and **To** times, or click **Select next minute**. Leave both empty for the whole video.
4. Click **Download video**, **Extract transcript** or **Social clip**. You can close the popup while it works; open it again to see progress.

**Social clip titles** start as the video's own title. Edit it in the box (two lines; the line break is where the bubble breaks), untick **Captions** if you don't want them, and click **Render**.

**Write with Claude** (optional, needs an API key) writes a "who on what" title from the section's transcript, like "Nvidia CEO Jensen Huang / on China export rules".

**Generate tweet** (optional, needs an API key) drafts a tweet to post with the clip: who's speaking and on what, then their most quotable line from the section, word for word, e.g.

```text
$NBIS CEO Arkady Volozh on AI data centers:

"quote from the section"
```

Edit it in the box, then click **Copy**.

Both call the Claude API (Claude Opus 5.5) with the video's title, the page title, the channel, the description, the section's transcript and two still frames from the clip (so it can tell which guest is speaking), nothing else. Each takes about 3–5 seconds and costs a cent or two. They need your own Anthropic API key, saved once in the macOS Keychain (never in a file). **This is optional: skip it unless you have a key and want these two buttons.** In Terminal, run this. When it says `password data for new item`, paste the API key (not your Mac password) and press Return. Nothing shows while you paste:

```bash
security add-generic-password -U -a "$USER" -s "AliClip Anthropic API key" -w
```

## What it can't do

- **Protected video** (Netflix, Disney+, Prime Video, Apple TV+ and other DRM services) can't be saved. The popup says so.
- Live streams can only be saved whole once the replay is up.
- Speech-to-text is English only. Videos with captions in other languages still work through their captions.
- Windows and Linux aren't supported.

## Troubleshooting

- **The popup shows "One-time setup"**: the helper isn't installed. Run `bash install.sh` in the AliClip folder.
- **After updating AliClip** (new download or `git pull`): run `bash install.sh` again, then click the reload icon on AliClip at `chrome://extensions`. Don't click Remove: that's not needed and you'd have to load it again.
- **YouTube downloads stop working**: YouTube changes often. Run `brew upgrade yt-dlp`.
- **"Press play on the video first"** while it's playing: reload the page and press play again.
- **"No Claude API key yet"** after Write with Claude or Generate tweet: save the key with the `security add-generic-password` command above. If it says the key was refused, run the command again with a working key.
- **Transcripts or Social clips ask to install again** after a Homebrew update: Homebrew moved to a new Python version. Click Install (it only fetches the small Python packages again).

## Please use it fairly

AliClip is for personal use: saving clips you're allowed to keep, quoting, research, and your own content. Respect each site's terms and the rights of the people who made the video.

## How it works

- **YouTube**: the helper runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) with the video link and your time range.
- **Other sites**: the extension watches the tab's video requests (HLS, DASH or plain MP4), finds the stream that matches the playing video, and fetches only the pieces covering your section with the tab's own access. The helper joins and cuts them with [ffmpeg](https://ffmpeg.org).
- **Transcripts**: captions first (YouTube, TikTok, or captions inside the stream). Otherwise only the audio is fetched and transcribed on your Mac with Parakeet via sherpa-onnx.
- **Social clips**: ffmpeg renders the vertical video; captions are timed to the word from the speech model.

| Path | What |
|---|---|
| `extension/` | The Chrome extension (the folder you load) |
| `helper/aliclip_host.py` | Mac helper Chrome talks to: yt-dlp, ffmpeg, speech-to-text, rendering |
| `helper/fonts/` | Open Sans Bold for Social clip titles and captions |
| `install.sh` | Installs the helper and the optional features |
| `SETUP.md`, `CLAUDE.md` | Setup steps for Claude Code |
| `test/` | Command-line tests that drive the helper without Chrome |

## License

MIT, see [LICENSE](LICENSE). Open Sans is under the SIL Open Font License ([helper/fonts/OFL.txt](helper/fonts/OFL.txt)). The Parakeet speech model (NVIDIA, CC BY 4.0) is downloaded from the sherpa-onnx release at install time and isn't part of this repository.
