import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = { title: 'GhostPilot' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="antialiased text-zinc-100">
        {children}
      </body>
    </html>
  );
}
