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

# Blending. Terminals have no alpha channel, so the script mixes each cell's color itself: a pane of tinted glass
# fading in over a rainbow, from clear on the left to solid on the right. Then faint text, which the renderer draws
# half transparent over whatever is behind it.
printf '%sBlending%s\n' "$bold" "$reset"
awk 'BEGIN {
    columns = 72
    for (row = 0; row < 2; row++) {
        for (column = 0; column < columns; column++) {
            hue = column / columns * 6
            sector = int(hue); fraction = hue - sector
            split("255 255 0 0 0 255", red_by); split("0 255 255 255 0 0", green_by); split("0 0 0 255 255 255", blue_by)
            next_sector = (sector + 1) % 6
            red = red_by[sector + 1] + (red_by[next_sector + 1] - red_by[sector + 1]) * fraction
            green = green_by[sector + 1] + (green_by[next_sector + 1] - green_by[sector + 1]) * fraction
            blue = blue_by[sector + 1] + (blue_by[next_sector + 1] - blue_by[sector + 1]) * fraction
            if (row == 1) {
                # The glass: a dark teal, more opaque to the right.
                alpha = column / (columns - 1)
                red = red * (1 - alpha) + 20 * alpha
                green = green * (1 - alpha) + 60 * alpha
                blue = blue * (1 - alpha) + 70 * alpha
            }
            printf "\033[48;2;%d;%d;%dm ", red, green, blue
        }
        printf "\033[0m\n"
    }
}'
for color in 196 214 226 46 51 21 201; do printf '\033[48;5;%sm\033[2;38;5;231m faint \033[0m' "$color"; done
printf '\n\n'

# A picture: the Mandelbrot set, two pixels a cell. Each cell is an upper half block, its foreground the top pixel and
# its background the bottom one.
printf '%sPixels%s\n' "$bold" "$reset"
awk 'BEGIN {
    columns = 72; rows = 24; limit = 48
    for (row = 0; row < rows; row++) {
        for (column = 0; column < columns; column++) {
            for (half = 0; half < 2; half++) {
                x0 = -2.35 + column / columns * 3.3
                y0 = -1.1 + (row * 2 + half) / (rows * 2) * 2.2
                x = 0; y = 0; steps = 0
                while (x * x + y * y < 4 && steps < limit) {
                    next_x = x * x - y * y + x0
                    y = 2 * x * y + y0
                    x = next_x
                    steps++
                }
                # Dark far from the set, through blue and violet to gold at its edge, and black inside.
                shade = (steps == limit) ? 0 : steps / limit
                red[half] = int(255 * 9 * (1 - shade) * shade ^ 3)
                green[half] = int(255 * 15 * (1 - shade) ^ 2 * shade ^ 2)
                blue[half] = int(255 * 8.5 * (1 - shade) ^ 3 * shade)
            }
            printf "\033[38;2;%d;%d;%dm\033[48;2;%d;%d;%dm\342\226\200", red[0], green[0], blue[0], red[1], green[1], blue[1]
        }
        printf "\033[0m\n"
    }
}'
printf '\n'

printf '%sYou are%s %s, in %s\n' "$bold" "$reset" "${TEAPARTTY_USER:-$USER}" "$PWD"
