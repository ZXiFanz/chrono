"""查看器最热的两条查询：索引有没有用上、单次耗时多少（只读，不改库）。"""
import sqlite3
import time

p = r"F:\chrono\chrono.db"
c = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=5)

day_from = "2026-09-30T00:00:00"
day_to = "2026-10-01T00:00:00"
month_from = "2026-09-01T00:00:00"

q_meta = ("SELECT COUNT(*), COALESCE(SUM(duration_s),0), COALESCE(MAX(ended_at),'') "
          "FROM usage_log WHERE ended_at > ? AND started_at < ?")
q_rows = ("SELECT process_name, started_at, ended_at, duration_s FROM usage_log "
          "WHERE ended_at > ? AND started_at < ?")

print("== 行数与索引 ==")
print("  行数:", c.execute("select count(*) from usage_log").fetchone()[0])
print("  索引:", [r[0] for r in c.execute("select name from sqlite_master where type='index'")])

for label, a, b in (("今日", day_from, day_to), ("本月", month_from, day_to)):
    print(f"== {label} ==")
    for name, q in (("meta", q_meta), ("rows", q_rows)):
        plan = c.execute("EXPLAIN QUERY PLAN " + q, (a, b)).fetchall()
        print(f"  {name} 计划:", [r[3] for r in plan])
        t = time.perf_counter()
        n = 0
        for _ in range(20):
            cur = c.execute(q, (a, b))
            r = cur.fetchall()
            n = len(r)
        dt = (time.perf_counter() - t) / 20 * 1000
        print(f"  {name} 结果 {n} 行, 平均 {dt:.2f} ms/次")

print("== 页面/写入统计 ==")
for k in ("page_size", "page_count", "wal_autocheckpoint", "journal_mode", "synchronous"):
    print(f"  {k} =", c.execute(f"pragma {k}").fetchone())
c.close()
