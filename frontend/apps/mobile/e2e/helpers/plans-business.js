// A new BC business on its trial, with one client, a service and a pending invite, and the bearer its owner signs in with.
if (
    typeof AUTH_ADMIN_URL === "undefined" ||
    typeof AUTH_URL === "undefined" ||
    typeof API_URL === "undefined" ||
    typeof E2E_NAMESPACE === "undefined"
)
    throw new Error(
        "the auth, API or namespace URL is not set: run the flows through the native lane",
    );
var stamp = String(Date.now());
var email = "plans-" + stamp + "+" + E2E_NAMESPACE + "@example.com";
var password = "Juniper-Harbour-" + Math.random().toString(36).slice(2, 8);
http.post(AUTH_ADMIN_URL + "/admin/identities", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
        schema_id: "default",
        traits: { email: email, name: "Plan Check" },
        credentials: { password: { config: { password: password } } },
        verifiable_addresses: [{ value: email, via: "email", verified: true, status: "completed" }],
    }),
});
var flow = json(http.get(AUTH_URL + "/self-service/login/api").body);
var token = json(
    http.post(AUTH_URL + "/self-service/login?flow=" + flow.id, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method: "password", identifier: email, password: password }),
    }).body,
).session_token;
function call(path, body, business) {
    var headers = { "Content-Type": "application/json", "X-Session-Token": token };
    if (business) headers["X-Business-Id"] = business;
    var sent = http.post(API_URL + path, { headers: headers, body: JSON.stringify(body) });
    if (sent.status >= 300)
        throw new Error("POST " + path + " failed: " + sent.status + " " + sent.body);
    return json(sent.body);
}
var business = call("/v1/onboarding", {
    name: "Plan Check Studio",
    slug: "plans-" + stamp + "-" + E2E_NAMESPACE,
    province: "BC",
    subject: null,
}).id;
call("/v1/clients", { name: "Rowan Plan Check" }, business);
call(
    "/v1/items",
    {
        kind: "service",
        name: "Trim and style",
        duration_min: 30,
        price_cents: 5500,
        deposit_type: "none",
        online_bookable: false,
    },
    business,
);
call(
    "/v1/staff/invites",
    { email: "invitee-" + stamp + "+" + E2E_NAMESPACE + "@example.com", role: "staff" },
    business,
);
output.plans = { email: email, password: password, business: business };
