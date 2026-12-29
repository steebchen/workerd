import { defineCloudflareConfig } from "@opennextjs/cloudflare";
const none = { name: "ploy-prerendered-images", async get() { return null; }, async set() {}, async delete() {} };
export default defineCloudflareConfig({ incrementalCache: none });
