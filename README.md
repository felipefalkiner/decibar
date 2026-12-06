# Decibar

Chrome extension (MV3, personal use) that shows the audio level (dB) of every
video player on the page, **even when the player is muted**, in the style of the OBS mixer.

- **Meter over the video**: L/R bars on the edge of each player.
- **Side-panel mixer**: click the extension icon to open one
  strip per player, with the channel name, held peak, RMS, live loudness
  (LUFS) and a mono check (phase).
- **Report**: record a stretch and generate an image with a loudness chart
  (LUFS) of each stream over time and a summary table.

Works with players in cross-origin iframes (such as `player.twitch.tv`),
because the content script runs in every frame.

![Meters over four players and the side-panel mixer](docs/images/meters.png)

## How it measures without listening

Audio is read with `video.captureStream()`, which does not depend on the
player's mute or volume. The extension plays nothing: the `AudioContext` is not
connected to the output, it only feeds the `AnalyserNode`s.

Two quirks of `captureStream()` in Chrome (verified) that the code works around:

- A capture taken the instant the video starts playing may stay silent
  forever. That is why the extension waits for 1 s of playback before capturing,
  and a watchdog recaptures when a playing video delivers only zeros (1.5 s, then
  with a growing interval up to 10 s).
- Only the most recent capture of a video receives audio. If another extension or
  the page itself also captures the same video, one of the two goes silent.

## Reading the meter (same as OBS)

- Green up to -20 dB, yellow up to -9 dB, red above.
- The bright part is the peak (falls at 20 dB/s); the black line is the RMS; the
  colored line at the top is the held peak (1.5 s).
- In the panel: big number = held peak, RMS below it.

## Loudness and mono check

Below the meter, each strip shows:

- **LUFS**: short-term loudness (3 s). This is the measure to compare how
  loud streams sound; peak and RMS are for clipping.
- **Mono**: loudness of the L+R mixdown minus the stereo loudness, also over
  3 s. 0 means identical channels (a voice in the center); about -3 means
  unrelated channels (wide stereo). It turns red at -6 LU or lower: the channels
  are cancelling each other.
- **Correlation bar**: phase correlation between L and R over 1 s, from -1
  (left) to +1 (right). The marker turns red below 0.

Why it matters: if one channel of a stream has its phase inverted (a mixer
channel with the phase button on, for example), stereo still sounds almost
normal, but whoever listens in mono (many phones) loses everything that is in
the center, usually the voice. The mono check catches that while the stream
is on.

## Report

In the panel, **Record report** starts storing one sample every 250 ms per
stream; **Stop and generate** opens the report in a tab, with **Download PNG** and
**Copy image**. Hovering over the chart shows each stream's values.

![Report with the loudness of four streams over 20 minutes and the summary table](docs/images/report.png)

- Curve: short-term loudness (3 s), in approximate LUFS (ITU-R BS.1770
  K-weighting done with `BiquadFilter`).
- Table: integrated loudness (gates at -70 LUFS and -10 LU), difference from the
  loudest stream, worst mono drop (lowest mono minus stereo short-term
  loudness), time out of phase (negative correlation), max peak, time above
  -1 dBFS, time in silence (below -60 LUFS) and time measured.
- Streams whose mono drops 6 LU or more also get their mono curve, dashed.
- Streams are identified by channel name: if the page reloads in the
  middle of the recording, the stream stays on the same line.
- Keep the panel open while recording. The report is saved every 15 s;
  if the panel closes, **Last report** opens what was recorded up to that point.

## Install

1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → choose this folder.

## Meter on videos, per tab

The meter over the players is switched on or off **per tab**: turning it off
in one tab leaves the others alone. New tabs start with it on. Tabs where it
is off show **OFF** on the extension icon.

- Shortcut: **Alt+Shift+B** switches the current tab (change it at
  `chrome://extensions/shortcuts`). Chrome only applies a suggested shortcut
  on a fresh install: after updating from an older version, set it on that
  page if it still shows the old one.
- In the panel, **Meter on videos (this tab)** shows and switches the active tab.
- Side and size are the same for all tabs.

## Notes

- Chrome may keep a frame's audio suspended until there is a click in it
  (autoplay policy). When that happens the panel shows
  **click the player** on the strip: one click anywhere on the player releases it.
- Cross-origin media without CORS cannot be read; those videos do not appear.
- When the meter over the video is off in a tab and the panel is not showing
  that tab, the extension releases the audio there and measures nothing.

## Screenshots

The images in [`docs/images`](docs/images) are rendered with headless Chrome
from the pages in [`docs/`](docs), which run the real `content.js`,
`panel.html` and `report.js` with a fake `chrome.*`. Headless Chrome captures
silence, so the players there feed a synthetic signal to the analysers. To
regenerate them, run `sh docs/render.sh` (needs Node and Chrome; Git Bash on
Windows).

## License

[MIT](LICENSE)
