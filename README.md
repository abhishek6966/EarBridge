# EarBridge

**Hear your surroundings in your good ear, using any earbuds.**

EarBridge is a free web app for people who are deaf in one ear. It listens through the phone mic and plays the live sound only into the earbud on the hearing side, so you pick up conversations from your deaf side too. It is a software take on the idea behind CROS hearing aids.

![EarBridge overview](architecture.svg)

> **Status:** early prototype. Not a medical device and not a replacement for an audiologist.

## Try it now

No install needed. It runs in your phone browser.

1. Open the live page: `(https://abhishek6966.github.io/EarBridge/)`
2. Tap **Share, then Add to Home Screen** to keep it like an app.
3. Pair your earbuds, then open EarBridge.
4. Pick your **deaf ear**, tick the earbuds box, tap **Start listening**.
5. In the Microphone list choose the **phone's own microphone**, not your earbuds.
6. Keep the screen on. Start with low volume and raise it slowly.


## What it does

| Feature | Status |
|---|---|
| Live sound to the good ear only | Yes |
| Works with any earbuds, wired or Bluetooth | Yes |
| Volume boost, 0 to +24 dB, smooth with no clicks | Yes |
| Voice focus for clearer speech | Yes |
| Noise cleanup that keeps voices and turns down steady noise | Yes |
| Echo and squeal control for sound leaking from the earbuds | Yes |
| Soft limiter that does not boost the noise floor | Yes |
| Automatic recovery after calls and notification sounds | Yes |
| Find the voice: arrow and ticks that point to where someone is talking, works on any phone | Experimental |
| Deaf-side alert: tick in good ear and screen glow | Experimental |
| Deaf-side alert: vibration | Only where the browser allows it (Safari does not) |

## How it works

```mermaid
flowchart LR
  M[Phone mic] --> C[Speech cleanup<br/>noise, echo, boost, limiter]
  C --> V[Voice focus]
  V --> P[Pan to good ear]
  P --> E[Earbuds]
  M --> F[Find the voice<br/>turn in a circle + compass]
  F --> A2[Arrow + ticks to the voice]
  A2 --> E
  M --> D[Left/right mic compare]
  D --> N{New sound on<br/>deaf side?}
  N -->|yes| A[Tick, glow, vibration]
  A --> E
```

- **Phone mic on purpose.** The browser's own echo cancellation stays off. Turning it on puts the phone into a call path, which often switches to the earbud microphone (the wrong ear) and to low-quality Bluetooth. Echo that leaks from the earbuds back into the phone mic is removed in the app instead.
- **Speech cleanup** tracks steady background noise on each frequency and turns those parts down. While someone is talking it holds that noise estimate still, so the voice is not learned as noise and then deleted. Between phrases it turns the leftover noise down further. It also lines the microphone up with the sound just played into the earbuds and turns down the delayed copy that leaks back in. A notch catches a squeal if feedback starts. Start at 5 out of 10. Very high settings can make voices sound thin.
- **Boost** changes smoothly, then a limiter only turns loud peaks down. It does not add the makeup gain that was lifting background noise back up. If sound stays loud, the app lowers the volume by itself.
- **Calls and notifications** can pause the microphone. EarBridge watches for this and resumes on its own. If the phone refuses, an orange **Tap to resume** button appears.
- **Find the voice** solves the hardest part of hearing with one ear: knowing where a sound comes from. Hold the phone upright at your chest and turn slowly in a full circle while the person talks. Your body blocks a little of the voice when the phone faces away, so the app records loudness by compass heading and finds the loudest direction. It then shows an arrow, tells you left or right with a clock position, warns when the voice is on your deaf side, and plays two quick ticks in your good ear when you face it. Run it again if the person moves.
- **Deaf-side alert** compares loudness on the phone's two mic channels. You calibrate once by clapping on your deaf side. It only works if the browser gives a real two-channel mic.

## For music, calls and videos

No web page can capture other apps' audio. Use the phone's system setting instead: on iPhone, Settings > Accessibility > Audio & Visual, turn on **Mono Audio** and slide **Balance** to your good ear. On Android, Settings > Accessibility > Audio adjustment.

## Tips for the best sound

- Move the phone closer to the person talking instead of using a very high boost. Above +18 dB the leftover noise comes up too.
- Use the phone mic and keep it uncovered. Point it toward the person on your deaf side.
- If the sound is hollow or repeats, hold the phone a little away from the earbuds.
- Wired or LE Audio earbuds have the least delay.

## Known limits

- Normal Bluetooth earbuds add about 150 to 250 ms delay. You can still hear the voice twice: once through the air and once, late, through the earbuds. That gap is the earbuds. The app removes the copy that leaks back into the phone mic, which is the one that squeals.
- Noise cleanup cannot separate a voice from another voice or from music.
- Do not rely on EarBridge for traffic or safety. The phone mic can miss sounds from your deaf side.
- Browsers pause web audio if the screen locks, so keep the screen on.
- Find the voice depends on a quiet-enough room and a talker who keeps talking during the turn. It needs Motion and Orientation access, which the phone asks for the first time.
- True per-earbud direction sensing needs mics in each bud, which phones do not expose.

## Files

```
index.html         the page
nr-core.js         live speech cleanup, echo control, and limiter
architecture.svg   the overview illustration
README.md          this file
```

## Safety

Start quiet and raise the volume slowly. The soft limiter protects against sudden peaks, but you are still responsible for a safe listening level. Talk to an audiologist about CROS or bone-conduction options for permanent use.
