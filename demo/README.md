# teapartty demo

Files to start a demo session with: drop this folder on the lobby (or pick it with "a folder") before clicking
"New session". It lands in the shell's starting directory as `demo/`. Everything runs in the `base` image.

- `intro.sh` shows what the terminal draws: a banner, 16, 256, and truecolor colors, text styles, and box drawing.
- `fizzbuzz.sh` has two bugs to fix together. `test.sh` says what's wrong, and turns green once it's fixed.
- `guess.sh` is a guessing game to hand to someone in the audience.

The uploaded files aren't executable, so run them with `bash`.

## The demo image

`image/` is a public image with all of this already in `/workspace` (executable), to start a session with through
"Your own image..." in the lobby, which shows off images of your own too. It adds a small Odin project with a
failing test and some git history (`cd project && odin test .`, then `lazygit`), and programs that exercise the terminal:
btop, cmatrix, sl, `figlet hi | lolcat`, cowsay, toilet, tmux, nvim. The shell runs as `demo`, with sudo.

Build and push it from the repo's root, on a machine with Docker (after `docker login ghcr.io`):

```sh
docker build --platform linux/amd64 -f demo/image/Dockerfile -t ghcr.io/<user>/teapartty-demo:1 .
docker push ghcr.io/<user>/teapartty-demo:1
```

GitHub makes a new package private, so make it public once (the package's settings on GitHub, Change visibility).
Start one session with it before presenting, so it's already copied into our registry and starts quickly on stage.

## A run sheet (about 5 minutes)

1. Create the session with this folder, then `cd demo && bash intro.sh`.
2. Share the link (Share, then link sharing on) and let people join. Point at things with your mouse.
3. `bash test.sh` fails. Open `vim fizzbuzz.sh` and point at the loop.
4. Someone raises their hand. Click their avatar to give them control, and they fix it. `bash test.sh` passes.
5. Someone without control tries typing: it's refused.
6. Take back control and run `htop`. Resize your window, and everyone's view follows.
7. Give control to someone for `bash guess.sh`.
8. Scroll back with the wheel, copy some output, then End the session. Everyone sees it end at once.

The bugs, if you need them: the loop stops at 99 (`<` should be `<=`), and multiples of 15 print `Fizz` (the
FizzBuzz check has to come first).
