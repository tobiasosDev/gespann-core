#!/bin/sh
# Renders intro.html and outro.html to the transparent images the run videos open and end with
# (orchestrator/src/sandbox/scripts.rs, videos_script). Needs Chrome or Chromium; pass its path as $CHROME.
set -eu
cd "$(dirname "$0")"
chrome="${CHROME:-google-chrome}"
shot() { "$chrome" --headless --disable-gpu --hide-scrollbars --default-background-color=00000000 --virtual-time-budget=5000 --window-size="$2" --screenshot="$PWD/$3" "file://$PWD/$1"; }
shot intro.html 1040,212 replay-intro.png
shot outro.html 1200,480 replay-outro.png
