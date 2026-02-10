# What was going wrong

This doc sums up the main issues users were seeing and why they happened. 
---

## Problems

**1. Some requests were extremely slow or never completed**

A few things were going on. Payment had a retry loop that could run up to 1000 times with a 100 ms wait between tries. If the payment service kept failing, the request could hang for a very long time and look like it would never finish. I capped retries at 5 and made sure I return a clear error instead of hanging.

Another issue was the category tree. It was built by walking up and down the category hierarchy. If the data had a loop (e.g. category A’s parent is B, and B’s parent is A), the code would recurse forever and either blow the stack or run for ages. I added a simple guard: we track which categories we’ve already seen and stop at a maximum depth so a bad dataset can’t freeze the request.

Product search was also heavy: it loaded every product from the DB and then filtered in memory. That’s fine for a small list but doesn’t scale. I didn’t change the “load all and filter” part here, but I fixed the cache so at least repeated searches for the same term are fast and correct (see point 4).

---

**2. Intermittent errors in certain flows**

Orders were the main source. Creating an order did several things: save the order, save each item, and decrease product stock. The stock update wasn’t awaited—it was fired off in the background. So sometimes the next step (or another request) would still see the old stock, and you’d get “not enough stock” or overselling depending on timing. On top of that, nothing was wrapped in a transaction. If something failed halfway (e.g. after saving two items), you could end up with a half-created order and stock already deducted for those two items. I now run the whole create in a single transaction and update stock inside that transaction so everything commits or rolls back together.

Payment was also flaky by design: the mock fails about 10% of the time. That’s expected. The problem was that when it failed after all retries, it was throwing a plain JavaScript `Error` instead of a proper HTTP error, so the response was vague. I fixed that so the API returns a clear “payment unavailable” style message.

Cancelling an order restores stock for each item. That was done without a transaction and without locking, so under concurrency you could get wrong or inconsistent stock. I put cancel in a transaction as well so restoring stock and marking the order cancelled happen atomically.

---

**3. Data was sometimes inconsistent or missing**

Same root causes as above. The unawaited stock update and lack of transactions meant order creation could leave the database in an inconsistent state (order and items saved but stock not updated, or only partly updated). Fixing create and cancel with transactions and proper awaited updates addressed that.

For users, after creating a new user the code was only invalidating the “list all users” cache. I weren’t writing the new user into the “get user by ID” cache. So right after create, if you called GET user by ID for that new user, you could get a miss or stale data until the cache expired. I now set the new user in the cache on create so the by-ID endpoint sees it immediately.

Product search had a different bug: the cache key was the same for every search (literally the string `"product-search"`). So the first search that ran would store its results under that key, and every other search no matter what term you typed you would get those same results back until the cache expired. I changed the key so it includes both the search term and a version, and I bump the version when products change. That way each query has its own cache entry and search results stay correct.

---

**4. Cache behavior didn’t match expectations**

The product search key issue is the big one: one key for all queries meant “search for X” and “search for Y” could return the same list. Now the key is per query and I invalidate when products are created, updated, or deleted so the cache reflects reality.

I also had a mismatch with Redis. The README and env sample said you could set `REDIS_DB`, but the app was hardcoding Redis DB 0. So if you thought you were using DB 1, you weren’t. I made the app read `REDIS_DB` from the environment so the cache really uses the DB you expect.

---

**5. Some failures produced vague or misleading error messages**

When payment failed after all retries, the code rethrew the last error. That was a generic `Error`, so Nest would turn it into a 500 and the client might see something unhelpful or inconsistent. I now throw a proper HTTP exception (e.g. “Payment service unavailable”) so the response is clear and stable.

Batch product updates were the same story. If one product in the batch failed (e.g. not found), it only logged it and then threw a generic “Batch processing failed” at the end. You had no idea which product or why. I now collect the errors and include them in the response (e.g. “Product #3: Product #3 not found”) so you can see exactly what went wrong.

The “order with full details” endpoint was building a response that included a circular reference (order → user → latestOrder → order). Then the code ran `JSON.stringify` on it, which throws when it hits a cycle. So the user got a 500 and a technical message about “circular structure” instead of a normal payload. I removed that circular reference and now return a plain object (user fields + items) so the endpoint works and the error goes away.

---
