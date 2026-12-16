package cart

import "core:testing"

@(test)
test_subtotal :: proc(t: ^testing.T) {
    items := []Item{{"tea", 2_50, 4}, {"teapot", 10_00, 1}}
    testing.expect_value(t, subtotal(items), 20_00)
}

@(test)
test_no_discount_under_the_threshold :: proc(t: ^testing.T) {
    items := []Item{{"kettle", 99_99, 1}}
    testing.expect_value(t, total(items), 99_99)
}

@(test)
test_discount_at_the_threshold :: proc(t: ^testing.T) {
    // Exactly $100.00 gets the discount too.
    items := []Item{{"cup", 50_00, 2}}
    testing.expect_value(t, total(items), 90_00)
}

@(test)
test_discount_over_the_threshold :: proc(t: ^testing.T) {
    items := []Item{{"samovar", 200_00, 1}}
    testing.expect_value(t, total(items), 180_00)
}
