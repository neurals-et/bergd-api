/**
 * Bergd API: Landing page code carousel.
 *
 * The panel replicates the site's real Expressive Code block exactly:
 * same tokens (--sl-color-bg-inline-code background, gray-5 hairline border,
 * 0 radius, --sl-text-code font, EC's 1.7 line-height and padding), same
 * syntax colors as the starlight-dark theme renders for bash (blue command
 * tokens, amber strings/URLs/JSON payloads, gray comments, pale punctuation),
 * and the always-visible copy button.
 *
 * Three simple demo slides (Send → Receive → Authenticate):
 *   - Auto-advances every 7 seconds (paused on hover/drag, disabled for
 *     prefers-reduced-motion users).
 *   - Story-style progress dots (bottom-right): the active dot fills as the
 *     slide's timer runs; clicking a dot jumps to that slide.
 *   - Users can swipe left/right (drag) to move between slides.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "motion/react";

const SLIDE_MS = 7000;

// Token rendering: colors starlight-dark emits for shell scripts
const T = {
	c: "tok-c", // comments: gray
	k: "tok-k", // curl / POST / flags: perwinkle blue
	s: "tok-s", // URLs, header strings, JSON payloads: amber
	p: "tok-p", // punctuation outside strings: pale ink
};

/** Each slide is a list of lines; each line is a list of [class, text] tokens. */
type Token = [string, string];
type Slide = { title: string; lines: Token[][] };

const API_URL = (typeof import.meta !== "undefined" && import.meta.env?.PUBLIC_API_URL) || "http://localhost:3889";

const slides: Slide[] = [
	{
		title: "Send & Receive",
		lines: [
			[[T.c, "# Send money (Telebirr wallet or CBE account, auto-routed)"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.k, "-X"],
				[T.p, " "],
				[T.k, "POST"],
				[T.p, " "],
				[T.s, `${API_URL}/api/money/send`],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_live_..."'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Content-Type: application/json"'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-d"], [T.p, " "], [T.s, "'{"]],
			[[T.p, "    "], [T.s, '"to": "0987654321",']],
			[[T.p, "    "], [T.s, '"amount": "250.00",']],
			[[T.p, "    "], [T.s, '"note": "Lunch share"']],
			[[T.p, "  "], [T.s, "}'"]],
			[],
			[[T.c, "# Verify received payment by receipt number"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.k, "-X"],
				[T.p, " "],
				[T.k, "POST"],
				[T.p, " "],
				[T.s, `${API_URL}/api/money/verify`],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_live_..."'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Content-Type: application/json"'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-d"], [T.p, " "], [T.s, "'{"]],
			[[T.p, "    "], [T.s, '"from": "0911555666",']],
			[[T.p, "    "], [T.s, '"amount": "100.00",']],
			[[T.p, "    "], [T.s, '"note": "Store Order #492"']],
			[[T.p, "  "], [T.s, "}'"]],
		],
	},
	{
		title: "Balance & Quote",
		lines: [
			[[T.c, "# Check account balance (auto-detects tied bank account)"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.s, `${API_URL}/api/balance`],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_live_..."']],
			[],
			[[T.c, "# Verify recipient name & transfer quote before sending"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.k, "-X"],
				[T.p, " "],
				[T.k, "POST"],
				[T.p, " "],
				[T.s, `${API_URL}/api/money/quote`],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_live_..."'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Content-Type: application/json"'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-d"], [T.p, " "], [T.s, "'{"]],
			[[T.p, "    "], [T.s, '"to": "1000987654321",']],
			[[T.p, "    "], [T.s, '"amount": "500.00"']],
			[[T.p, "  "], [T.s, "}'"]],
		],
	},
	{
		title: "Interbank & Receipt",
		lines: [
			[[T.c, "# Send interbank transfer via EthSwitch"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.k, "-X"],
				[T.p, " "],
				[T.k, "POST"],
				[T.p, " "],
				[T.s, `${API_URL}/api/money/bank/send`],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_live_..."'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Content-Type: application/json"'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-d"], [T.p, " "], [T.s, "'{"]],
			[[T.p, "    "], [T.s, '"bankCode": "AWASH",']],
			[[T.p, "    "], [T.s, '"accountNo": "01320876543210",']],
			[[T.p, "    "], [T.s, '"amount": "1500.00"']],
			[[T.p, "  "], [T.s, "}'"]],
			[],
			[[T.c, "# Cryptographic receipt verification"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.s, `${API_URL}/api/history/FT99281729`],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_live_..."']],
		],
	},
];

// Progress dot matching Image #1
function ProgressDot({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
	return (
		<button
			type="button"
			className="cc-dot"
			onClick={onClick}
			aria-label={`${label} (slide)`}
			title={label}
			style={{
				position: "relative",
				width: 10,
				height: 10,
				borderRadius: "50%",
				margin: 0,
				padding: 0,
				border: "none",
				background: active ? "#E4FCE4" : "rgba(228, 252, 228, 0.35)",
				cursor: "pointer",
				display: "inline-block",
				transition: "background 0.25s ease, transform 0.2s ease",
				transform: active ? "scale(1.15)" : "scale(1)",
			}}
		/>
	);
}

// Carousel
export const CodeCarousel = () => {
	const [index, setIndex] = useState(0);
	const [paused, setPaused] = useState(false);
	const [cycle, setCycle] = useState(0); // bumps on every slide change → restarts dot ring
	const reducedMotion = useMemo(
		() => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
		[],
	);

	const go = useCallback((next: number) => {
		setIndex((prev) => {
			const target = (next + slides.length) % slides.length;
			return target;
		});
		setCycle((c) => c + 1);
	}, []);

	// Auto-advance
	useEffect(() => {
		if (paused || reducedMotion) return;
		const t = setTimeout(() => go(index + 1), SLIDE_MS);
		return () => clearTimeout(t);
	}, [index, paused, reducedMotion, cycle, go]);

	const slide = slides[index];

	return (
		<div
			className="cc-shell not-content"
			onMouseEnter={() => setPaused(true)}
			onMouseLeave={() => setPaused(false)}
			style={{
				position: "relative",
				border: "1px solid color-mix(in srgb, var(--sl-color-gray-5, #1c4950), transparent 25%)",
				borderRadius: 0,
				background: "var(--sl-color-bg-inline-code, #0f343b)",
				overflow: "hidden",
			}}
		>
			<AnimatePresence initial={false} mode="wait">
				<motion.div
					key={cycle + slide.title}
					drag="x"
					dragConstraints={{ left: 0, right: 0 }}
					dragElastic={0.16}
					onDragEnd={(_, info) => {
						if (info.offset.x < -48 || info.velocity.x < -300) go(index + 1);
						else if (info.offset.x > 48 || info.velocity.x > 300) go(index - 1);
					}}
					initial={{ opacity: 0, x: 24 }}
					animate={{ opacity: 1, x: 0 }}
					exit={{ opacity: 0, x: -24 }}
					transition={{ duration: 0.45, ease: [0.22, 0.61, 0.36, 1] }}
					style={{ cursor: "grab", touchAction: "pan-y" }}
				>
					<pre
						className="cc-code"
						style={{
							margin: 0,
							padding: "17px 14px 18px",
							fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, Monaco, 'Liberation Mono', 'Courier New', monospace",
							fontSize: "var(--sl-text-code, 0.875rem)",
							lineHeight: 1.7,
							color: "#d6deeb",
							whiteSpace: "pre-wrap",
							userSelect: "text",
						}}
					>
						<code>
							{slide.lines.map((line, i) => (
								<span key={i} style={{ display: "block" }}>
									{line.map(([cls, text], j) => (
										<span key={j} className={cls}>
											{text}
										</span>
									))}
								</span>
							))}
						</code>
					</pre>
				</motion.div>
			</AnimatePresence>

			{/* Progress dots: bottom right */}
			<div
				className="cc-dots not-content"
				style={{
					position: "absolute",
					right: "1.1rem",
					bottom: "0.9rem",
					display: "flex",
					alignItems: "center",
					gap: "0.45rem",
					margin: 0,
					padding: 0,
					lineHeight: 0,
				}}
			>
				{slides.map((s, i) => (
					<ProgressDot
						key={s.title}
						label={s.title}
						active={i === index}
						onClick={() => go(i)}
					/>
				))}
			</div>
		</div>
	);
};

export default CodeCarousel;
