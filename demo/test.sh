#!/usr/bin/env bash
# Checks fizzbuzz.sh against the right answer, and shows the first lines that differ.

expected() {
    for (( number = 1; number <= 100; number++ )); do
        if (( number % 15 == 0 )); then echo FizzBuzz
        elif (( number % 3 == 0 )); then echo Fizz
        elif (( number % 5 == 0 )); then echo Buzz
        else echo "$number"
        fi
    done
}

if diff <(expected) <(bash "$(dirname "$0")/fizzbuzz.sh") > /tmp/fizzbuzz.diff; then
    printf '\033[1;32mPASS\033[0m fizzbuzz prints all 100 lines correctly\n'
else
    printf '\033[1;31mFAIL\033[0m fizzbuzz differs from the expected output (expected < actual >):\n'
    head -n 12 /tmp/fizzbuzz.diff
    exit 1
fi
