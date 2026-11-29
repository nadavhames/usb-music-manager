import type { ElectrobunConfig } from "electrobun";

export default {
	app: {
		name: "usb-music-manager",
		identifier: "usbmusicmanager.electrobun.dev",
		version: "0.1.0",
		description: "Download music from YouTube straight onto a USB stick.",
	},
	build: {
		// Bun is Electrobun's default, best-tested main-process runtime and the
		// only one with the high-level BrowserWindow/RPC API this app uses.
		// See docs/ARCHITECTURE.md for the runtime comparison.
		mainProcess: "bun",
		bun: {
			entrypoint: "src/bun/index.ts",
			minify: true,
		},
		views: {
			mainview: {
				entrypoint: "src/mainview/index.ts",
				minify: true,
				// The page loads it as a classic <script>: an IIFE keeps the
				// module's top-level names off `window` (e.g. a `history`
				// variable would otherwise collide with window.history).
				format: "iife",
			},
		},
		copy: {
			"src/mainview/index.html": "views/mainview/index.html",
			"src/mainview/index.css": "views/mainview/index.css",
		},
		// Use the OS webview (WebView2 on Windows 10/11, WebKitGTK on Linux)
		// instead of bundling Chromium: ~150 MB smaller and shares memory
		// with Edge, which Windows already keeps loaded.
		mac: { bundleCEF: false },
		linux: { bundleCEF: false },
		win: { bundleCEF: false },
	},
	runtime: {
		exitOnLastWindowClosed: true,
		// Problem reports (Settings → "Something not working?"). Set these as
		// environment variables / CI secrets when building — never commit them
		// (this repository is public). Both are optional.
		//   USB_MUSIC_SUPPORT_EMAIL  → "Email the developer" opens the user's mail app addressed to you
		//   USB_MUSIC_REPORT_KEY     → Web3Forms access key: sends the report straight to that email
		supportEmail: process.env["USB_MUSIC_SUPPORT_EMAIL"] ?? "",
		reportFormKey: process.env["USB_MUSIC_REPORT_KEY"] ?? "",
	},
	release: {
		baseUrl: "https://github.com/nadavhames/usb-music-manager/releases/latest/download",
	},
} satisfies ElectrobunConfig;
