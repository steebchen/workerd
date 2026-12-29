export const dynamic = "force-dynamic";
export default function Page() {
  return (
    <main>
      <h1>Home</h1>
      {Array.from({ length: 200 }, (_, i) => (
        <p key={i}>Row {i} of the page</p>
      ))}
    </main>
  );
}
