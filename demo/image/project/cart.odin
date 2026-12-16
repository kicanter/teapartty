// A shopping cart's total, with 10% off orders of $100.00 or more. Money is in cents, so it adds up exactly.
package cart

DISCOUNT_THRESHOLD :: 100_00
DISCOUNT_PERCENT :: 10

Item :: struct {
    name:     string,
    price:    int, // cents
    quantity: int,
}

// What the items cost before any discount.
subtotal :: proc(items: []Item) -> int {
    sum := 0
    for item in items {sum += item.price * item.quantity}
    return sum
}

// The subtotal, less the discount if it's at least the threshold.
total :: proc(items: []Item) -> int {
    amount := subtotal(items)
    if amount > DISCOUNT_THRESHOLD {
        amount -= amount * DISCOUNT_PERCENT / 100
    }
    return amount
}
