/**
 * Bergd API: Landing page code carousel.
 *
 * Three compact curl examples (Send & Receive, Balance & Quote, Interbank & Receipt):
 *   - Auto-advances every 7s (pauses on hover/focus/reduced-motion).
 *   - Dedicated footer bar keeps navigation controls and dots cleanly separated
 *     from code lines with comfortable touch targets and zero line-wrap collision.
 *   - Horizontal scroll inside `<pre>` preserves command alignment on narrow screens
 *     without expanding the page layout.
 */
import React, { useCallback, useEffect, useState } from "react";
import { motion } from "motion/react";

const SLIDE_MS = 7000;

const T = {
	c: "tok-c",
	k: "tok-k",
	s: "tok-s",
	p: "tok-p",
};

type Token = [string, string];
type Slide = { title: string; lines: Token[][] };

const API_URL = (typeof import.meta !== "undefined" && import.meta.env?.PUBLIC_API_URL) || "http://localhost:3889";

const slides: Slide[] = [
	{
		title: "Send & Receive",
		lines: [
			[[T.c, "# Send money (Telebirr or CBE)"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.k, "-X"],
				[T.p, " "],
				[T.k, "POST"],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.s, `${API_URL}/api/money/send`], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_..."'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Content-Type: application/json"'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-d"], [T.p, " "], [T.s, "'{"]],
			[[T.p, "    "], [T.s, '"to": "0987654321",']],
			[[T.p, "    "], [T.s, '"amount": "250.00",']],
			[[T.p, "    "], [T.s, '"note": "Lunch share"']],
			[[T.p, "  "], [T.s, "}'"]],
			[],
			[[T.c, "# Verify payment receipt"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.k, "-X"],
				[T.p, " "],
				[T.k, "POST"],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.s, `${API_URL}/api/money/verify`], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_..."'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Content-Type: application/json"'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-d"], [T.p, " "], [T.s, `'{"txnId": "v2-..."}'`]],
		],
	},
	{
		title: "Balance & Quote",
		lines: [
			[[T.c, "# Check account balance"]],
			[[T.k, "curl"], [T.p, " "], [T.k, "-s"], [T.p, " \\"]],
			[[T.p, "  "], [T.s, `${API_URL}/api/balance`], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_..."']],
			[],
			[[T.c, "# Quote recipient & fees"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.k, "-X"],
				[T.p, " "],
				[T.k, "POST"],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.s, `${API_URL}/api/money/quote`], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_..."'], [T.p, " \\"]],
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
			[[T.c, "# Interbank transfer via EthSwitch"]],
			[
				[T.k, "curl"],
				[T.p, " "],
				[T.k, "-s"],
				[T.p, " "],
				[T.k, "-X"],
				[T.p, " "],
				[T.k, "POST"],
				[T.p, " \\"],
			],
			[[T.p, "  "], [T.s, `${API_URL}/api/money/bank/send`], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_..."'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Content-Type: application/json"'], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-d"], [T.p, " "], [T.s, "'{"]],
			[[T.p, "    "], [T.s, '"bankCode": "AWASH",']],
			[[T.p, "    "], [T.s, '"accountNo": "01320876543210",']],
			[[T.p, "    "], [T.s, '"amount": "1500.00"']],
			[[T.p, "  "], [T.s, "}'"]],
			[],
			[[T.c, "# Receipt verification"]],
			[[T.k, "curl"], [T.p, " "], [T.k, "-s"], [T.p, " \\"]],
			[[T.p, "  "], [T.s, `${API_URL}/api/history/FT99281729`], [T.p, " \\"]],
			[[T.p, "  "], [T.k, "-H"], [T.p, " "], [T.s, '"Authorization: Bearer bgd_..."']],
		],
	},
];

function ProgressDot({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
	return (
		<button
			type="button"
			className={`cc-dot${active ? " is-active" : ""}`}
			onClick={onClick}
			aria-label={`Show ${label}`}
			aria-pressed={active}
			title={label}
		>
			<span className="cc-dot-pip" aria-hidden="true" />
		</button>
	);
}

export const CodeCarousel = () => {
	const [index, setIndex] = useState(0);
	const [paused, setPaused] = useState(false);
	const [reducedMotion, setReducedMotion] = useState(false);

	useEffect(() => {
		if (typeof window === "undefined" || !window.matchMedia) return;
		const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
		setReducedMotion(mq.matches);
		const onChange = () => setReducedMotion(mq.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);

	const go = useCallback((next: number) => {
		setIndex(((next % slides.length) + slides.length) % slides.length);
	}, []);

	useEffect(() => {
		if (paused || reducedMotion) return;
		const t = setTimeout(() => go(index + 1), SLIDE_MS);
		return () => clearTimeout(t);
	}, [index, paused, reducedMotion, go]);

	const slide = slides[index];

	return (
		<div
			className="cc-shell not-content"
			onMouseEnter={() => setPaused(true)}
			onMouseLeave={() => setPaused(false)}
			onFocus={() => setPaused(true)}
			onBlur={() => setPaused(false)}
		>
			<motion.div
				key={index}
				className="cc-viewport"
				initial={reducedMotion ? false : { opacity: 0.7, x: 8 }}
				animate={{ opacity: 1, x: 0 }}
				transition={{ duration: 0.18, ease: [0.22, 0.61, 0.36, 1] }}
			>
				<pre className="cc-code" tabIndex={0}>
					<code>
						{slide.lines.map((line, i) => (
							<span key={i} className="cc-line">
								{line.length === 0 ? "\u00A0" : line.map(([cls, text], j) => (
									<span key={j} className={cls}>
										{text}
									</span>
								))}
							</span>
						))}
					</code>
				</pre>
			</motion.div>

			<div className="cc-bar not-content">
				<span className="cc-title">{slide.title}</span>
				<div className="cc-controls">
					<button
						type="button"
						className="cc-nav"
						onClick={() => go(index - 1)}
						aria-label="Previous code example"
					>
						<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
							<path d="M10 3.5L5.5 8L10 12.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
						</svg>
					</button>
					<div className="cc-dots">
						{slides.map((s, i) => (
							<ProgressDot
								key={s.title}
								label={s.title}
								active={i === index}
								onClick={() => go(i)}
							/>
						))}
					</div>
					<button
						type="button"
						className="cc-nav"
						onClick={() => go(index + 1)}
						aria-label="Next code example"
					>
						<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
							<path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
						</svg>
					</button>
				</div>
			</div>
		</div>
	);
};

export default CodeCarousel;
