#!/usr/bin/env bash
# A tour of what the shared terminal draws: a banner, colors, text styles, box drawing, and who's here.

bold=$'\033[1m' reset=$'\033[0m'
green=$'\033[38;5;150m' amber=$'\033[38;5;180m'

printf '%s' "$green$bold"
cat <<'BANNER'
  _                              _   _
 | |_ ___  __ _ _ __   __ _ _ __| |_| |_ _   _
 | __/ _ \/ _` | '_ \ / _` | '__| __| __| | | |
 | ||  __/ (_| | |_) | (_| | |  | |_| |_| |_| |
  \__\___|\__,_| .__/ \__,_|_|   \__|\__|\__, |
               |_|                       |___/
BANNER
printf '%s\n' "$reset"
printf '%sA terminal for the whole table.%s One shell, everyone watching, one person typing.\n\n' "$amber" "$reset"

printf '%sThe 16 colors%s\n' "$bold" "$reset"
for color in {0..15}; do printf '\033[48;5;%sm   ' "$color"; done
printf '%s\n\n' "$reset"

printf '%sThe 256 colors (a slice)%s\n' "$bold" "$reset"
for color in {16..231}; do
    printf '\033[48;5;%sm ' "$color"
    (( (color - 15) % 36 == 0 )) && printf '%s\n' "$reset"
done
printf '%s\n' "$reset"

printf '%sTruecolor%s\n' "$bold" "$reset"
for step in {0..71}; do
    red=$(( 255 - step * 255 / 71 )) green_=$(( step * 255 / 71 )) blue=$(( 128 + step ))
    printf '\033[48;2;%s;%s;%sm ' "$red" "$green_" "$blue"
done
printf '%s\n\n' "$reset"

printf '%sText styles%s  \033[1mbold\033[0m  \033[3mitalic\033[0m  \033[4munderline\033[0m  \033[4:3mcurly\033[0m  \033[4:4mdotted\033[0m  \033[9mstrike\033[0m  \033[7minverse\033[0m  \033[2mfaint\033[0m\n\n' "$bold" "$reset"

# Box drawing, in UTF-8 bytes.
h=$'\xe2\x94\x80' v=$'\xe2\x94\x82'
tl=$'\xe2\x95\xad' tr=$'\xe2\x95\xae' bl=$'\xe2\x95\xb0' br=$'\xe2\x95\xaf'
line=$(printf "%.0s$h" {1..40})
printf '%s%s%s\n' "$tl" "$line" "$tr"
printf '%s %-38s %s\n' "$v" "Hand over control from your avatars." "$v"
printf '%s %-38s %s\n' "$v" "Raise your hand to ask for it." "$v"
printf '%s%s%s\n\n' "$bl" "$line" "$br"

printf '%sYou are%s %s, in %s\n' "$bold" "$reset" "${TEAPARTTY_USER:-$USER}" "$PWD"
