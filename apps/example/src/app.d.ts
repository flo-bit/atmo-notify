declare global {
	namespace App {
		interface Locals {
			did: string | null;
		}
	}
	namespace Cloudflare {
		interface Env {
			DB: D1Database;
			VAPID_SUBJECT: string;
			VAPID_PUBLIC_KEY: string;
			VAPID_PRIVATE_JWK: string;
		}
	}
}

export {};
