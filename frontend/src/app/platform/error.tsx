"use client";

export default function PlatformError({ reset }: Readonly<{ error: Error & { digest?: string }; reset: () => void }>) {
  return (
    <main className="workspace-state" role="alert">
      <h1>Platform workspace unavailable</h1>
      <p>We could not load this platform workspace. Please try again.</p>
      <button className="secondary-button" onClick={() => reset()}>Try again</button>
    </main>
  );
}
