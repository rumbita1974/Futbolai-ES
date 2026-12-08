// pages/api/check-env.ts — public endpoint, so it only reports set/not set (never any part of a key)
import type { NextApiRequest, NextApiResponse } from 'next';

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  const isSet = (name: string) => !!process.env[name];

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    environment: process.env.NODE_ENV,
    GROQ_API_KEY: isSet('GROQ_API_KEY'),
    GROQ_MODEL: process.env.GROQ_MODEL || 'openai/gpt-oss-120b (default)',
    OLD_PUBLIC_GROQ_KEY_STILL_SET: isSet('NEXT_PUBLIC_GROQ_API_KEY'),
    ANTHROPIC_API_KEY_optional: isSet('ANTHROPIC_API_KEY'),
    FOOTBALL_DATA_API_KEY: isSet('FOOTBALL_DATA_API_KEY') || isSet('NEXT_PUBLIC_FOOTBALL_DATA_API_KEY'),
    BSD_API_KEY: isSet('NEXT_PUBLIC_BSD_API_KEY'),
    YOUTUBE_API_KEY: isSet('NEXT_PUBLIC_YOUTUBE_API_KEY') || isSet('YOUTUBE_API_KEY'),
  });
}
