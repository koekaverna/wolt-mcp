/** Server instructions shown to MCP clients (both modes). */
export const SERVER_INSTRUCTIONS =
        "Wolt (food and grocery delivery). The server builds baskets and shows checkout previews; the user pays in the Wolt app. " +
        "Short path for a shopping list: resolve_list(venue_slug, lines) once -> ask the user only about ambiguous/not_found lines -> " +
        "update_basket(venue_slug, operations) once -> checkout_preview. Other paths: compare_venues (same list at 2-5 stores), " +
        "reorder(purchase_id from list_orders), find_venues (kind=grocery for supermarkets), get_menu/get_item to browse. " +
        "Preferences (get_preferences/update_preferences) hold the default address, favourite products per venue and brands to avoid; " +
        "resolve_list uses them. Basket, checkout, orders and addresses need a login (auth_status explains how). " +
        "Prices: \"x\" is a display string, \"x_minor\" the amount in cents.";
