#!/usr/bin/env bash
# Guess the number: hand control to someone and let them play.

secret=$(( RANDOM % 100 + 1 ))
tries=0
printf '\033[1mI picked a number from 1 to 100.\033[0m\n'
while true; do
    read -r -p "Your guess: " guess || exit 0
    if ! [[ $guess =~ ^[0-9]+$ ]]; then
        echo "That's not a number."
        continue
    fi
    tries=$(( tries + 1 ))
    if (( guess < secret )); then
        printf '\033[33mHigher.\033[0m\n'
    elif (( guess > secret )); then
        printf '\033[33mLower.\033[0m\n'
    else
        printf '\033[1;32mGot it in %d tries!\033[0m\n' "$tries"
        exit 0
    fi
done
