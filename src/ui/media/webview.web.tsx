// Desktop (web build): the embed page goes in a sandboxed iframe instead of a native WebView.
import React from 'react';

type Props = { source: { html: string; baseUrl?: string }; style?: unknown; onError?: () => void; [key: string]: unknown };

export function WebView({ source, onError }: Props) {
  return React.createElement('iframe', {
    srcDoc: source.html,
    style: { border: 0, width: '100%', height: '100%', background: '#090912' },
    sandbox: 'allow-scripts allow-same-origin allow-presentation allow-popups',
    allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen',
    referrerPolicy: 'strict-origin-when-cross-origin',
    onError,
  });
}
