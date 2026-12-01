'use client';

import { useState, type MouseEvent } from 'react';

const REPO = 'https://github.com/theonetrade/pynecore-strategies';

/**
 * A promo card above the list. The first sentence is the title and links to the repository; the rest is
 * collapsed by default and opens with the chevron button. The short link stays visible in both states.
 */
export function Promo() {
  const [open, setOpen] = useState(false);
  /** A click anywhere on the card toggles it, except on the links and the chevron (which toggles itself), and not while text is selected. */
  const onCardClick = (e: MouseEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('a, button')) return;
    if (window.getSelection()?.toString()) return;
    setOpen((v) => !v);
  };
  return (
    <blockquote className="promo" cite={REPO} onClick={onCardClick}>
      <a className="promo-title" href={REPO} target="_blank" rel="noopener noreferrer">
        1000+ TradingView strategies and indicators, compiled to Python
      </a>
      <button
        type="button"
        className={`promo-toggle${open ? ' open' : ''}`}
        aria-expanded={open}
        aria-controls="promo-body"
        aria-label={open ? 'Show less' : 'Show more'}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M3.5 6l4.5 4.5L12.5 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="promo-body" id="promo-body">
          <p>
            No need to open TradingView or use a browser; you can run indicators and batch-test trading strategies
            right on your local machine!
          </p>
          <ul>
            <li><strong>449 trading strategies:</strong> Includes TradingView community strategies that can be called directly from Python for testing.</li>
            <li><strong>471 technical indicators:</strong> Includes publicly available indicators such as SuperTrend and MACD, supporting standalone execution.</li>
            <li><strong>High-precision conversion:</strong> 384 strategies and 458 indicators are bit-for-bit consistent, and the rest are verified with tolerance checks.</li>
            <li><strong>Multi-exchange data:</strong> access candlestick charts from exchanges such as Binance, Bybit and Gate via CCXT.</li>
            <li><strong>Batch testing:</strong> CSV output including trade records, win rate, drawdowns and profit/loss ratios for convenient secondary analysis.</li>
            <li><strong>AI agent integration:</strong> supports integration with tools such as Codex and Claude Code for researching, modifying and testing strategies.</li>
          </ul>
        </div>
      )}
      <a className="promo-link" href={REPO} target="_blank" rel="noopener noreferrer">
        github.com/theonetrade/pynecore-strategies <span aria-hidden="true">↗</span>
      </a>
    </blockquote>
  );
}
