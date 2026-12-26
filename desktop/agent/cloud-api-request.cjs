const retryableStatuses = new Set([502, 503, 504]);

async function requestCloudApi(cloud, pathname, body, method, fetchRequest, wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))) {
  const attempts = method === "GET" ? 3 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    let response;
    try {
      response = await fetchRequest(`${cloud.baseUrl}${pathname}`, {
        method,
        headers: { authorization: `Bearer ${cloud.credential}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
      if (attempt < attempts - 1 && retryableStatuses.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        await wait(500 * (attempt + 1));
        continue;
      }
      let payload;
      try { payload = await response.json(); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        payload = null;
      }
      if (!response.ok) {
        throw Object.assign(new Error(payload?.error || `Haven Cloud returned ${response.status}.`), {
          httpStatus: response.status,
          responseType: response.headers.get("content-type") || "",
        });
      }
      if (!payload) throw new Error("Haven Cloud returned an invalid response.");
      return payload;
    } catch (error) {
      if (error.httpStatus || (response && error.message === "Haven Cloud returned an invalid response.")) throw error;
      if (attempt < attempts - 1) {
        await wait(500 * (attempt + 1));
        continue;
      }
      throw Object.assign(new Error("Could not reach Haven Cloud. Check your connection and try again."), { cause: error, code: "CLOUD_CONNECTION_FAILED" });
    }
  }
}

module.exports = { requestCloudApi };
