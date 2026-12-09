import { AppPageSkeleton, FilterToolbarSkeleton, PageHeaderSkeleton, TableCardSkeleton } from "@/components/app/page-skeleton";

export default function PartiesLoading() {
  return (
    <AppPageSkeleton>
      <PageHeaderSkeleton actionCount={2} />
      <FilterToolbarSkeleton filterCount={2} trailingActionCount={1} />
      <TableCardSkeleton columns={6} rows={6} />
    </AppPageSkeleton>
  );
}
