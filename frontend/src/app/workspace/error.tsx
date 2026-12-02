"use client";

export default function WorkspaceError({ reset }: Readonly<{ error: Error & { digest?: string }; reset: () => void }>) {
  return (
    <main className="workspace-state" role="alert">
      <h1>Workspace unavailable</h1>
      <p>We could not load this workspace. Please try again.</p>
      <button className="secondary-button" onClick={() => reset()}>Try again</button>
    </main>
  );
}
