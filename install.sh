#!/bin/bash
# AliClip setup. Installs the Mac helper and registers it with Chrome.
#
#   bash install.sh                  core only (download video, sections, MP3)
#   bash install.sh --transcribe     + Transcripts (speech-to-text on your Mac)
#   bash install.sh --social         + Social clips (includes Transcripts)
#   bash install.sh --core-only      never ask about the optional features
#   bash install.sh --model-from DIR use a Parakeet model folder already on this Mac
#
# Safe to run again (e.g. after updating AliClip): it overwrites the helper and
# skips anything already installed.
set -euo pipefail

EXT_ID="chhbipibdebpppcnllgjknhkjdnjffan"   # fixed by the "key" in extension/manifest.json
HOST_NAME="com.aliclip.helper"
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST_DIR="$HOME/Library/Application Support/AliClip"
HOST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
MODEL="sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"

WANT_T=""; WANT_S=""; ASK=1; MODEL_FROM=""
while [ $# -gt 0 ]; do
  case "$1" in
    --transcribe) WANT_T=1 ;;
    --social) WANT_S=1; WANT_T=1 ;;
    --core-only) ASK=0 ;;
    --model-from) MODEL_FROM="${2:-}"; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
  shift
done
[ -t 0 ] || ASK=0   # no questions when run without a keyboard (e.g. by Claude Code)

# ---------- checks ----------
if [ "$(uname)" != "Darwin" ]; then
  echo "AliClip works on macOS only."; exit 1
fi
BREW_BIN=""
for d in /opt/homebrew/bin /usr/local/bin; do
  [ -x "$d/brew" ] && BREW_BIN="$d" && break
done
if [ -z "$BREW_BIN" ]; then
  echo "Homebrew is needed first. Install it from https://brew.sh, then run this again."
  exit 1
fi

# ---------- core: python, ffmpeg, yt-dlp ----------
missing=()
[ -x "$BREW_BIN/python3" ] || missing+=(python)
[ -x "$BREW_BIN/ffmpeg" ] || missing+=(ffmpeg)
[ -x "$BREW_BIN/yt-dlp" ] || missing+=(yt-dlp)
if [ ${#missing[@]} -gt 0 ]; then
  echo "Installing with Homebrew: ${missing[*]}"
  "$BREW_BIN/brew" install "${missing[@]}"
fi
PY="$BREW_BIN/python3"

mkdir -p "$DEST_DIR/fonts" "$HOST_DIR" "$HOME/Downloads/AliClip"
# The helper runs with Homebrew's Python (Chrome starts it with a bare PATH).
{ echo "#!$PY"; tail -n +2 "$HERE/helper/aliclip_host.py"; } > "$DEST_DIR/aliclip_host.py"
chmod 755 "$DEST_DIR/aliclip_host.py"
cp "$HERE/helper/fonts/"* "$DEST_DIR/fonts/"
rm -rf "$DEST_DIR/__pycache__"
# AliClip 1.5 kept the speech model next to the helper; it now lives in models/.
if [ -d "$DEST_DIR/$MODEL" ] && [ ! -e "$DEST_DIR/models/$MODEL" ]; then
  mkdir -p "$DEST_DIR/models" && mv "$DEST_DIR/$MODEL" "$DEST_DIR/models/$MODEL"
fi

cat > "$HOST_DIR/$HOST_NAME.json" <<EOF
{
  "name": "$HOST_NAME",
  "description": "AliClip helper (yt-dlp + ffmpeg)",
  "path": "$DEST_DIR/aliclip_host.py",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
echo "AliClip helper installed (download video, sections, MP3)."

# ---------- optional features ----------
HELPER="$DEST_DIR/aliclip_host.py"
status() { "$PY" "$HELPER" --status; }
field() { "$PY" -c "import json,sys; d=json.load(sys.stdin); print(d$1)"; }
STATUS="$(status)"
T_OK=$(echo "$STATUS" | field "['transcribe']['installed']")
S_OK=$(echo "$STATUS" | field "['social']['installed']")

# A Parakeet model already on this Mac (e.g. from another app) is cloned instead of
# downloaded. Spotlight finds it; --model-from DIR names it directly.
if [ "$T_OK" != "True" ] && [ -z "$MODEL_FROM" ]; then
  while IFS= read -r cand; do
    case "$cand" in "$DEST_DIR"*) continue ;; esac
    if [ -f "$cand/tokens.txt" ] && [ -f "$cand/encoder.int8.onnx" ]; then MODEL_FROM="$cand"; break; fi
  done < <(mdfind "kMDItemFSName == '$MODEL'" 2>/dev/null || true)
fi

T_DL=$(echo "$STATUS" | field "['transcribe']['downloadMB']")
T_DISK=$(echo "$STATUS" | field "['transcribe']['diskMB']")
S_DL=$(echo "$STATUS" | field "['social']['downloadMB']")
S_DISK=$(echo "$STATUS" | field "['social']['diskMB']")
if [ -n "$MODEL_FROM" ]; then  # the model is copied, not downloaded
  T_DL=$((T_DL > 482 ? T_DL - 482 : 0)); S_DL=$((S_DL > 482 ? S_DL - 482 : 0))
fi

ask() {  # ask "question" -> 0 for yes
  local a; read -r -p "$1 [y/N] " a; [[ "$a" =~ ^[Yy] ]]
}

if [ "$T_OK" != "True" ] && [ -z "$WANT_T" ] && [ "$ASK" = 1 ]; then
  echo
  echo "Transcripts (optional): turns speech into text on your Mac with a free, open-source"
  echo "speech-to-text model. Download about $T_DL MB, about $T_DISK MB on disk."
  ask "Install Transcripts now?" && WANT_T=1
fi
if [ "$S_OK" != "True" ] && [ -z "$WANT_S" ] && [ "$ASK" = 1 ] && [ -n "$WANT_T" ]; then
  echo
  echo "Social clips (optional): vertical 1080x1920 videos with a title and captions."
  echo "Adds about $((S_DISK - T_DISK)) MB on top of Transcripts."
  ask "Install Social clips now?" && WANT_S=1
fi

MF=()
[ -n "$MODEL_FROM" ] && MF=(--model-from "$MODEL_FROM")
if [ -n "$WANT_S" ] && [ "$S_OK" != "True" ]; then
  echo "Installing Social clips (download about $S_DL MB, about $S_DISK MB on disk)…"
  [ -n "$MODEL_FROM" ] && echo "  Using the speech model already on this Mac: $MODEL_FROM"
  "$PY" "$HELPER" --install social ${MF[@]+"${MF[@]}"}
elif [ -n "$WANT_T" ] && [ "$T_OK" != "True" ]; then
  echo "Installing Transcripts (download about $T_DL MB, about $T_DISK MB on disk)…"
  [ -n "$MODEL_FROM" ] && echo "  Using the speech model already on this Mac: $MODEL_FROM"
  "$PY" "$HELPER" --install transcribe ${MF[@]+"${MF[@]}"}
fi

STATUS="$(status)"
echo
echo "Installed:"
echo "  Download video, sections, MP3: yes"
echo "  Transcripts:                   $(echo "$STATUS" | field "['transcribe']['installed']" | sed 's/True/yes/;s/False/no (the popup offers to install it)/')"
echo "  Social clips:                  $(echo "$STATUS" | field "['social']['installed']" | sed 's/True/yes/;s/False/no (the popup offers to install it)/')"
if [ "$(echo "$STATUS" | field "['social']['installed']")" = "True" ]; then
  if [ "$(echo "$STATUS" | field "['social']['claude']['key']")" != "True" ]; then
    echo "  Write with Claude:             optional. Titles start as the video's own title. To have"
    echo "                                 Claude write them, save an Anthropic API key in your Keychain:"
    echo "                                 security add-generic-password -U -a \"\$USER\" -s \"AliClip Anthropic API key\" -w"
  fi
fi
echo "  Saves to:                      $HOME/Downloads/AliClip"
