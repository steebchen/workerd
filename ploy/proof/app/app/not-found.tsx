export default function NotFound() {
	return <main><h1>Not found</h1>{Array.from({ length: 200 }, (_, i) => <p key={i}>Row {i} of the missing page</p>)}</main>;
}
