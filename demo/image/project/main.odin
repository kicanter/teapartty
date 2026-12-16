package cart

import "core:fmt"

// Prints a receipt for a sample order.
main :: proc() {
    items := []Item{{"sencha", 12_50, 2}, {"teapot", 45_00, 1}, {"cups", 7_50, 4}}
    for item in items {
        fmt.printfln("%-8s %2d x %6.2f", item.name, item.quantity, f64(item.price) / 100)
    }
    fmt.printfln("subtotal      %8.2f", f64(subtotal(items)) / 100)
    fmt.printfln("\x1b[1mtotal         %8.2f\x1b[0m", f64(total(items)) / 100)
}
