import { notFound } from "next/navigation";
export function generateStaticParams() {
	return [{ slug: ["one"] }, { slug: ["two"] }];
}
export async function generateMetadata({ params }: { params: Promise<{ slug?: string[] }> }) {
	const { slug } = await params;
	if (slug?.[0]?.startsWith("no")) notFound();
	return { title: slug?.join("/") };
}
export default async function Page({ params }: { params: Promise<{ slug?: string[] }> }) {
	const { slug } = await params;
	if (slug?.[0]?.startsWith("no")) notFound();
	return <main>{slug?.join("/")}</main>;
}
