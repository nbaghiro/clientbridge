// Asks the native lane to take the app's services away or back (ACTION offline|online), deliver PAYLOAD as a push, set the payment account (account), add a library photo (photo), give an account a security key (key), finish a bank authorization on the stand-in Stripe (bank), hold a card payment on an invoice open or close it (billing, PAYLOAD "card-open|card-close <invoice id>"), buy a gift card or package by card and dispute that charge (entitlement, PAYLOAD "card-gift-card <client id> <cents> <code>", "card-package <client id> <item id>" or "inquiry|escalate|lose|win <code or client id>"), settle a visit's deposit as paid by card (deposit, PAYLOAD "<booking id>"), leave a run-made business's trial some hours (trial, PAYLOAD "<business id> <owner email> <hours>"), start or end its plan (plan, PAYLOAD "<business id> active|canceled"), deliver a text to the business (text-in, PAYLOAD "<phone> <words>") or, in the Stripe lane, file client PAYLOAD as a purchaser (purchaser).
if (typeof CONTROL_URL === "undefined")
    throw new Error("CONTROL_URL is not set: run the flows through the native lane");
var sent = http.post(CONTROL_URL + "/" + ACTION, {
    body: typeof PAYLOAD === "undefined" ? "" : PAYLOAD,
});
if (sent.status !== 204) throw new Error("the lane refused " + ACTION + ": " + sent.body);
