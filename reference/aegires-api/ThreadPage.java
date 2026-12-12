package a.b.api;

import a.b.model.Channel;

import java.util.List;

/** Paginated result for forum thread queries. */
public final class ThreadPage {
    public final List<Channel> threads;
    public final boolean hasMore;
    public final int nextOffset;
    public final int totalResults;

    public ThreadPage(List<Channel> threads, boolean hasMore, int nextOffset, int totalResults) {
        this.threads = threads;
        this.hasMore = hasMore;
        this.nextOffset = nextOffset;
        this.totalResults = totalResults;
    }
}
