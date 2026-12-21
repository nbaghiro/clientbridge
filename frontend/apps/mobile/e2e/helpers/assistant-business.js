// A business of the flow's own for the assistant, so its Today holds only the flow's work. ACTION create opens it on its trial with a service, its owner's hours open all day every day and the assistant on (OFF set leaves it off), in output.ai; product adds a product NAME (output.ai.product); client adds a client NAME with a fresh phone, book books CLIENT with STAFF (the owner by default) on WHEN, today or tomorrow, invoice sends CLIENT a $10.00 invoice, member adds a ROLE member who has accepted, each in output[KEY]; call sends METHOD PATH BODY as AS (owner, or a member's KEY) and keeps the answer in output.call without failing; assistant turns the assistant ON or off.
if (
    typeof AUTH_ADMIN_URL === "undefined" ||
    typeof AUTH_URL === "undefined" ||
    typeof API_URL === "undefined" ||
    typeof E2E_NAMESPACE === "undefined"
)
    throw new Error(
        "the auth, API or namespace URL is not set: run the flows through the native lane",
    );
var DAY_MS = 86400000;
var MINUTE = 60000;
function uuid() {
    return "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, function () {
        return Math.floor(Math.random() * 16).toString(16);
    });
}
function identity(prefix, name) {
    var email = prefix + "-" + String(Date.now()) + "+" + E2E_NAMESPACE + "@example.com";
    var password = "Juniper-Harbour-" + Math.random().toString(36).slice(2, 8);
    var created = http.post(AUTH_ADMIN_URL + "/admin/identities", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            schema_id: "default",
            traits: { email: email, name: name },
            credentials: { password: { config: { password: password } } },
            verifiable_addresses: [
                { value: email, via: "email", verified: true, status: "completed" },
            ],
        }),
    });
    if (created.status !== 201) throw new Error("identity failed: " + created.status);
    var flow = json(http.get(AUTH_URL + "/self-service/login/api").body);
    var signed = http.post(AUTH_URL + "/self-service/login?flow=" + flow.id, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "password", identifier: email, password: password }),
    });
    if (signed.status !== 200) throw new Error("sign-in failed: " + signed.status);
    return {
        email: email,
        password: password,
        name: name,
        token: json(signed.body).session_token,
        identity: json(created.body).id,
    };
}
function send(token, method, path, body, business) {
    var headers = {
        "Content-Type": "application/json",
        "X-Session-Token": token,
        "Idempotency-Key": uuid(),
    };
    if (business) headers["X-Business-Id"] = business;
    var request = { method: method, headers: headers };
    if (method !== "GET") request.body = JSON.stringify(body || {});
    return http.request(API_URL + path, request);
}
function call(method, path, body) {
    var sent = send(output.ai.owner.token, method, path, body, output.ai.business);
    if (sent.status >= 300)
        throw new Error(method + " " + path + " failed: " + sent.status + " " + sent.body);
    return sent.body ? json(sent.body) : null;
}
function phone() {
    return (
        "250" +
        String(200 + Math.floor(Math.random() * 700)) +
        String(1000 + Math.floor(Math.random() * 9000))
    );
}
// the server's own offsets for the business zone, so days match what the app shows
function offsetAt(ms) {
    var minutes = 0;
    output.ai.offsets.forEach(function (o) {
        if (o[0] * 1000 <= ms) minutes = o[1];
    });
    return minutes * MINUTE;
}
function openAllWeek(staffId) {
    var path = "/v1/hours/" + staffId + "/week";
    var week = call("GET", path);
    call("POST", path, {
        request: {
            version: 2,
            business_id: output.ai.business,
            device_id: uuid(),
            operation_id: uuid(),
            created_at: new Date().toISOString(),
        },
        expected_revision: week.revision,
        days: [0, 1, 2, 3, 4, 5, 6].map(function (weekday) {
            return { weekday: weekday, available: true, start_time: "00:00", end_time: "23:59" };
        }),
    });
}

if (ACTION === "create") {
    var owner = identity("assistant", "Quill Harlow");
    output.ai = { owner: owner, offsets: null };
    var stamp = String(Date.now());
    var opened = send(owner.token, "POST", "/v1/onboarding", {
        name: "Quill Grooming " + stamp.slice(-5),
        slug: "assistant-" + stamp + "-" + E2E_NAMESPACE,
        province: "BC",
        subject: null,
    });
    if (opened.status >= 300) throw new Error("onboarding failed: " + opened.body);
    output.ai.business = json(opened.body).id;
    output.ai.offsets = json(http.get(API_URL + "/v1/zones").body).zones["America/Vancouver"];
    output.ai.owner.userId = call("GET", "/v1/me").user_id;
    output.ai.owner.staffId = call("GET", "/v1/staff/team").members.filter(function (m) {
        return m.role === "owner";
    })[0].id;
    output.ai.service = call("POST", "/v1/items", {
        kind: "service",
        name: "Coat trim",
        duration_min: 30,
        price_cents: 5500,
        deposit_type: "none",
        online_bookable: false,
    }).id;
    openAllWeek(output.ai.owner.staffId);
    if (typeof OFF === "undefined") call("PATCH", "/v1/business", { assistant_enabled: true });
} else if (ACTION === "product") {
    output.ai.product = call("POST", "/v1/items", {
        kind: "product",
        name: NAME,
        price_cents: 1200,
    });
} else if (ACTION === "client") {
    var client = { name: NAME, phone: phone() };
    client.id = call("POST", "/v1/clients", client).id;
    output[KEY] = client;
} else if (ACTION === "book") {
    var staff = typeof STAFF === "undefined" ? output.ai.owner.staffId : STAFF;
    var nowWall = Date.now() + offsetAt(Date.now());
    var today = Math.floor(nowWall / DAY_MS) * DAY_MS;
    var day = WHEN === "tomorrow" ? today + DAY_MS : today;
    var last = day + 1405 * MINUTE;
    // today's visit starts just before now, or late at night the last that fits; tomorrow's at noon
    var first =
        WHEN === "tomorrow"
            ? day + 12 * 60 * MINUTE
            : Math.min(
                  last,
                  Math.max(day, Math.floor(nowWall / (5 * MINUTE)) * 5 * MINUTE - 10 * MINUTE),
              );
    var starts = [];
    for (var later = first; later <= last; later += 35 * MINUTE) starts.push(later);
    for (var earlier = first - 35 * MINUTE; earlier >= day; earlier -= 35 * MINUTE)
        starts.push(earlier);
    var booked = null;
    for (var i = 0; booked === null && i < starts.length; i++) {
        var wall = starts[i];
        var sent = send(
            output.ai.owner.token,
            "POST",
            "/v1/bookings",
            {
                client_id: CLIENT,
                item_id: output.ai.service,
                staff_id: staff,
                starts_at: new Date(wall - offsetAt(wall)).toISOString(),
                notify: false,
            },
            output.ai.business,
        );
        if (sent.status === 201) booked = json(sent.body);
        else if (sent.status !== 409)
            throw new Error("POST /v1/bookings failed: " + sent.status + " " + sent.body);
    }
    if (booked === null) throw new Error("no free half hour left " + WHEN);
    booked.dayLabel =
        ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(day).getUTCDay()] +
        " " +
        new Date(day).getUTCDate();
    output[KEY] = booked;
} else if (ACTION === "invoice") {
    output[KEY] = call("POST", "/v1/invoices", {
        client_id: CLIENT,
        lines: [
            { description: "Coat care", quantity: 1, unit_amount_cents: 1000, tax_class: "exempt" },
        ],
        send: true,
    });
} else if (ACTION === "member") {
    var member = identity("assistant-" + ROLE, NAME);
    var invite = call("POST", "/v1/staff/invites", { email: member.email, role: ROLE });
    var joined = send(member.token, "POST", "/v1/staff/invites/accept", {
        token: invite.invite_token,
    });
    if (joined.status !== 200)
        throw new Error("accept failed: " + joined.status + " " + joined.body);
    member.id = json(joined.body).staff_id;
    if (ROLE === "staff") openAllWeek(member.id);
    output[KEY] = member;
} else if (ACTION === "call") {
    var as = AS === "owner" ? output.ai.owner : output[AS];
    var answer = send(
        as.token,
        METHOD,
        PATH,
        typeof BODY === "undefined" ? {} : JSON.parse(BODY),
        output.ai.business,
    );
    output.call = { status: answer.status, body: answer.body ? json(answer.body) : null };
} else if (ACTION === "assistant") {
    call("PATCH", "/v1/business", { assistant_enabled: ON === "true" });
} else {
    throw new Error("ACTION is create, product, client, book, invoice, member, call or assistant");
}
