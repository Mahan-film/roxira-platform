import {
  AppPageSkeleton,
  FilterToolbarSkeleton,
  PageHeaderSkeleton,
  StatCardsSkeleton,
  TableCardSkeleton,
} from "@/components/app/page-skeleton";

export default function AiConnectionsLoading() {
  return (
    <AppPageSkeleton>
      <PageHeaderSkeleton actionCount={2} wideDescription />
      <StatCardsSkeleton count={4} withSubtext />
      <FilterToolbarSkeleton filterCount={2} />
      <TableCardSkeleton columns={5} rows={6} withCardHeader />
    </AppPageSkeleton>
  );
}
