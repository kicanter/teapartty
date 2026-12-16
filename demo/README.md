# teapartty demo

Files to start a demo session with: drop this folder on the lobby (or pick it with "a folder") before clicking
"New session". It lands in the shell's starting directory as `demo/`. Everything runs in the `base` image.

- `intro.sh` shows what the terminal draws: a banner, 16, 256, and truecolor colors, text styles, and box drawing.
- `fizzbuzz.sh` has two bugs to fix together. `test.sh` says what's wrong, and turns green once it's fixed.
- `guess.sh` is a guessing game to hand to someone in the audience.

The uploaded files aren't executable, so run them with `bash`.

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
