# Records docs/demo.gif with vhs (https://github.com/charmbracelet/vhs).
# From the repository root, after `npm run build`:
#
#   vhs docs/demo.tape
#
# It runs on live data, so the numbers change from day to day. A hidden
# first run fills the cache, so the recorded runs show the report at once.

Output docs/demo.gif

Require node

Set Shell bash
Set FontSize 16
Set Width 900
Set Height 470
Set Padding 20
Set TypingSpeed 40ms
Set Framerate 15
Set Theme "Dracula"
Set WaitPattern /\$$/

Hide
Type `export PS1='$ ' FORCE_COLOR=1 CLI="$PWD/dist/cli.js" && ciflakes() { node "$CLI" "$@"; } && cd "$(mktemp -d)"`
Enter
Type "ciflakes vitejs/vite --badge flaky.svg >/dev/null 2>&1; rm flaky.svg; clear"
Enter
Wait@300s
Show

Sleep 300ms
Type "ciflakes vitejs/vite --badge flaky.svg"
Sleep 300ms
Enter
Wait
Sleep 5s
