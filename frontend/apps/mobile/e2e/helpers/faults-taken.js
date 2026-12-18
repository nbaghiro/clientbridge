// Waits up to 90 seconds until the lane's model stand-in has taken every fault queued for TOKEN, so a flow acts while a slow call is still held.
if (typeof CONTROL_URL === "undefined")
    throw new Error("CONTROL_URL is not set: run the flows through the native lane");
function taken() {
    var sent = http.post(CONTROL_URL + "/faults-taken", { body: TOKEN });
    if (sent.status !== 200) throw new Error("the lane refused faults-taken: " + sent.body);
    return json(sent.body).taken;
}
var deadline = Date.now() + 90000;
while (!taken()) {
    if (Date.now() > deadline)
        throw new Error("after 90 seconds the stand-in has not taken the faults for " + TOKEN);
}
