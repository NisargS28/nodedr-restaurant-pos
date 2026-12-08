#!/usr/bin/env python3
"""Run against an isolated, migrated and demo-seeded Docker stack."""

import os
import re
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

BASE_URL = os.getenv("STAFF_URL", "http://localhost:1996")
BRANCH = "demo-branch"


with sync_playwright() as playwright:
    executable = os.getenv("BROWSER_EXECUTABLE")
    browser = playwright.chromium.launch(executable_path=executable)
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    page.goto(f"{BASE_URL}/login")
    page.locator("#email").fill(os.getenv("STAFF_EMAIL", "owner@demo.local"))
    page.locator('input[type="password"]').first.fill(os.getenv("STAFF_PASSWORD", "Password123!"))
    page.locator('form button[type="submit"]').click()
    page.wait_for_url(re.compile(r"/dashboard"), timeout=20000)

    def request(method, path, data=None):
        separator = "&" if "?" in path else "?"
        return context.request.fetch(
            f"{BASE_URL}/api/v1{path}{separator}branchId={BRANCH}", method=method, data=data
        )

    def get(path):
        response = request("GET", path)
        assert response.ok, (path, response.status, response.text())
        return response.json()

    def post(path, data):
        response = request("POST", path, data)
        assert response.ok, (path, response.status, response.text())
        return response.json()

    suffix = uuid4().hex[:6]
    item_name = f"Counter Vadapav {suffix}"
    item = post("/menu/items", {
        "name": item_name,
        "categoryId": get("/menu/categories")[0]["id"],
        "price": 35,
        "taxRatePercent": 5,
    })
    floor = get("/tables/floors")[0]
    table = post("/tables", {
        "floorId": floor["id"], "number": f"QS-{suffix}", "capacity": 2,
    })

    def order_ids():
        return {
            order["id"]
            for tab in ("active", "history")
            for order in get(f"/orders/manage?tab={tab}")
        }

    page.goto(f"{BASE_URL}/pos")
    page.get_by_role("button", name="Quick Service", exact=True).click()
    page.get_by_role("tab", name="Eat-in").click()
    page.get_by_title(item_name, exact=True).click()
    page.get_by_role("button", name=item_name, exact=True).click()
    page.get_by_label("Preparation notes").fill("Less spicy")
    page.get_by_role("button", name="Save notes").click()
    before = order_ids()
    page.get_by_role("button", name="Cash", exact=True).click()
    dialog = page.get_by_role("dialog")
    expect(dialog.get_by_label("Cash received")).to_have_value("35.00")
    page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)
    assert order_ids() == before
    print("PASS Closing the cash dialog creates no order", flush=True)

    page.get_by_role("button", name="Cash", exact=True).click()
    dialog.get_by_label("Cash received").fill("20")
    expect(dialog.get_by_role("button", name="Record payment")).to_be_disabled()
    dialog.get_by_label("Cash received").fill("50")
    expect(dialog.get_by_text("Change ₹15.00")).to_be_visible()

    submitted = []

    def lose_checkout_response(route):
        response = route.fetch()
        assert response.ok, (response.status, response.text())
        submitted.append(response.json())
        route.abort()

    checkout_route = "**/api/v1/orders/quick-service/checkout?*"
    page.route(checkout_route, lose_checkout_response)
    dialog.get_by_role("button", name="Record payment").click()
    expect(dialog.get_by_text(re.compile("Payment status is uncertain"))).to_be_visible()
    assert len(submitted) == 1
    page.unroute(checkout_route)
    page.reload()
    page.get_by_role("button", name="Retry same payment").click()
    paid = submitted[0]
    expect(page.get_by_text(f"Order #{paid['orderNumber']} paid")).to_be_visible()
    expect(page.get_by_text("Change due ₹15.00")).to_be_visible()
    expect(page.get_by_text("Remaining balance")).to_be_visible()
    expect(page.get_by_role("button", name="Print KOT")).to_be_visible()
    assert order_ids() - before == {paid["id"]}
    detail = get(f"/orders/{paid['id']}")
    assert detail["type"] == "DINE_IN" and detail["tableId"] is None
    assert detail["status"] == "PAID" and float(detail["taxAmount"]) == 1.67
    assert len(detail["payments"]) == len(detail["kots"]) == 1
    assert detail["items"][0]["kitchenNote"] == "Less spicy"
    assert float(detail["payments"][0]["tendered"]) == 50
    receipt = request("GET", f"/orders/{paid['id']}/receipt")
    assert receipt.ok and item_name in receipt.text()
    print("PASS Cash, change, receipt, notes, KOT, and retry after a lost response", flush=True)
    page.get_by_role("button", name="New order").click()

    cart = {"type": "TAKEAWAY", "items": [{"menuItemId": item["id"], "quantity": 1}]}
    before = order_ids()
    sale = {**cart, "method": "CARD", "requestId": str(uuid4())}
    rejected = request("POST", "/orders/quick-service/checkout", {**sale, "totalDue": 30})
    assert rejected.status == 409, rejected.text()
    assert order_ids() == before
    for method in ("CARD", "UPI"):
        tender = {**sale, "method": method, "totalDue": 35, "requestId": str(uuid4()), "reference": f"demo-{method}"}
        result = post("/orders/quick-service/checkout", tender)
        replay = post("/orders/quick-service/checkout", tender)
        assert replay["id"] == result["id"]
        detail = get(f"/orders/{result['id']}")
        assert detail["type"] == "TAKEAWAY" and detail["status"] == "PAID"
        assert len(detail["payments"]) == len(detail["kots"]) == 1
        assert detail["payments"][0]["method"] == method
    print("PASS Price mismatch rolls back the sale, and Card and UPI each settle once", flush=True)

    concurrent = {**cart, "method": "CASH", "totalDue": 35, "requestId": str(uuid4())}
    replayed = page.evaluate(
        """async ({ branch, sale }) => Promise.all([1, 2].map(async () => {
            const response = await fetch(`/api/v1/orders/quick-service/checkout?branchId=${branch}`, {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify(sale),
            });
            return { status: response.status, body: await response.json() };
        }))""",
        {"branch": BRANCH, "sale": concurrent},
    )
    assert all(response["status"] == 201 for response in replayed), replayed
    first, second = (response["body"] for response in replayed)
    assert first["id"] == second["id"]
    detail = get(f"/orders/{first['id']}")
    assert len(detail["payments"]) == len(detail["kots"]) == 1
    print("PASS Simultaneous retries return one sale, one payment and one KOT", flush=True)

    page.goto(f"{BASE_URL}/pos?tableId={table['id']}")
    page.get_by_title(item_name, exact=True).click()
    send = page.get_by_role("button", name="Send to kitchen", exact=True)
    before = order_ids()
    send.click()
    expect(page.get_by_text("Waiting for the kitchen")).to_be_visible()
    created = order_ids() - before
    assert len(created) == 1
    table_order = created.pop()
    detail = get(f"/orders/{table_order}")
    assert detail["status"] == "OPEN" and detail["tableId"] == table["id"]
    assert len(detail["kots"]) == 1 and len(detail["payments"]) == 0
    page.get_by_role("button", name=re.compile("Complete payment")).click()
    expect(page.get_by_text(f"Order #{detail['orderNumber']} paid")).to_be_visible()
    assert get(f"/orders/{table_order}")["status"] == "PAID"
    print("PASS Table Service sends the KOT before taking payment", flush=True)

    customer_name = f"Hold customer {suffix}"
    customer = post("/customers", {"name": customer_name})
    hold_label = f"Waiting for guest {suffix}"
    holds_path = "/orders/quick-service/holds"
    page.goto(f"{BASE_URL}/pos")
    page.get_by_role("tab", name="Eat-in").click()
    page.get_by_title(item_name, exact=True).click()
    page.get_by_title(item_name, exact=True).click()
    page.get_by_role("button", name=item_name, exact=True).click()
    page.get_by_label("Preparation notes").fill("Pack sauce separately")
    page.get_by_role("button", name="Save notes").click()
    page.get_by_role("button", name="Customer", exact=True).click()
    page.get_by_placeholder(re.compile("Attach customer")).fill(customer_name)
    page.get_by_role("button", name=customer_name).click()
    before_hold = order_ids()
    page.get_by_role("button", name="Hold", exact=True).click()
    page.get_by_label("Cart label (optional)").fill(hold_label)
    page.get_by_role("button", name="Hold cart", exact=True).click()
    expect(page.get_by_text("Cart is empty")).to_be_visible()
    held = next(cart for cart in get(holds_path) if cart["label"] == hold_label)
    assert held["itemCount"] == 2 and held["subtotal"] == 70 and held["type"] == "DINE_IN"
    assert order_ids() == before_hold

    # Serve a walk-in on the same register before refreshing.
    page.get_by_role("tab", name="Takeaway").click()
    page.get_by_title(item_name, exact=True).click()
    page.get_by_role("button", name="Cash", exact=True).click()
    expect(dialog.get_by_label("Cash received")).to_have_value("35.00")
    dialog.get_by_role("button", name="Record payment").click()
    expect(page.get_by_role("button", name="New order")).to_be_visible()
    walk_in_ids = order_ids() - before_hold
    assert len(walk_in_ids) == 1
    walk_in = get(f"/orders/{walk_in_ids.pop()}")
    assert walk_in["customer"] is None and walk_in["items"][0]["quantity"] == 1
    page.get_by_role("button", name="New order").click()
    page.reload()

    page.get_by_role("button", name="Recall", exact=True).click()
    dialog.get_by_role("button", name=re.compile(hold_label)).click()
    expect(page.get_by_role("tab", name="Eat-in")).to_have_attribute("aria-selected", "true")
    expect(page.get_by_text("Pack sauce separately")).to_be_visible()
    expect(page.get_by_text(customer_name, exact=True)).to_be_visible()
    page.get_by_role("button", name="Cash", exact=True).click()
    expect(dialog.get_by_label("Cash received")).to_have_value("70.00")
    before_recall_payment = order_ids()
    dialog.get_by_role("button", name="Record payment").click()
    expect(page.get_by_role("button", name="New order")).to_be_visible()
    settled_ids = order_ids() - before_recall_payment
    assert len(settled_ids) == 1
    settled = get(f"/orders/{settled_ids.pop()}")
    assert settled["status"] == "PAID" and settled["customer"]["id"] == customer["id"]
    assert settled["items"][0]["quantity"] == 2
    assert settled["items"][0]["kitchenNote"] == "Pack sauce separately"
    assert len(settled["payments"]) == len(settled["kots"]) == 1
    assert all(cart["id"] != held["id"] for cart in get(holds_path))
    duplicate = request("POST", "/orders/quick-service/checkout", {
        **cart, "method": "CASH", "totalDue": 35, "requestId": str(uuid4()),
        "hold": {"id": held["id"], "revision": held["revision"]},
    })
    assert duplicate.status == 409
    print("PASS Hold, serve another guest, refresh, recall, and settle once", flush=True)
    page.get_by_role("button", name="New order").click()

    # Re-saving a recalled cart advances its revision, so an older register
    # cannot send the old draft. A changed quote must also leave the hold intact.
    draft = {**cart, "id": str(uuid4()), "saveId": str(uuid4()), "revision": 0}
    written = request("PUT", holds_path, draft)
    assert written.ok, written.text()
    first_revision = written.json()
    replay = request("PUT", holds_path, draft)
    assert replay.ok and replay.json() == first_revision
    resave = request("PUT", holds_path, {**draft, "saveId": str(uuid4()), "revision": first_revision["revision"]})
    assert resave.ok and resave.json()["revision"] == first_revision["revision"] + 1
    stale = request("POST", "/orders/quick-service/send", {**cart, "requestId": str(uuid4()), "hold": first_revision})
    assert stale.status == 409
    changed_price = request("POST", "/orders/quick-service/checkout", {
        **cart, "requestId": str(uuid4()), "hold": resave.json(), "method": "CARD", "totalDue": 31,
    })
    assert changed_price.status == 409
    assert get(f"{holds_path}/{draft['id']}")["revision"] == resave.json()["revision"]
    sent = post("/orders/quick-service/send", {**cart, "requestId": str(uuid4()), "hold": resave.json()})
    assert sent["status"] == "OPEN" and len(sent["kots"]) == 1 and not sent["payments"]
    assert all(hold["id"] != draft["id"] for hold in get(holds_path))
    print("PASS Re-hold, reject stale edits, preserve hold after failed checkout, and send to kitchen", flush=True)

    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(f"{BASE_URL}/pos")
    expect(page.get_by_role("button", name="Quick Service", exact=True)).to_have_attribute("aria-pressed", "true")
    page.get_by_role("button", name="View cart", exact=True).click()
    expect(page.get_by_role("button", name="Recall", exact=True)).to_be_visible()
    page.get_by_role("button", name="Back to menu").click()
    page.get_by_title(item_name, exact=True).click()
    page.get_by_role("button", name=re.compile("View cart")).click()
    page.get_by_role("button", name="Cash", exact=True).click()
    expect(page.get_by_role("dialog").get_by_role("button", name="Record payment")).to_be_visible()
    print("PASS Mobile cart and cash confirmation are reachable", flush=True)
    browser.close()
