#!/usr/bin/env bash
# Prints the numbers 1 to 100, but Fizz for multiples of 3, Buzz for multiples of 5, and FizzBuzz for multiples of
# both. It has two bugs. Run ./test.sh to see them, then fix this file together.

for (( number = 1; number < 100; number++ )); do
    if (( number % 3 == 0 )); then
        echo Fizz
    elif (( number % 5 == 0 )); then
        echo Buzz
    elif (( number % 15 == 0 )); then
        echo FizzBuzz
    else
        echo "$number"
    fi
done
