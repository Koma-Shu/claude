-- ============================================================
-- ARCADE — Migration v9: 放置されたオンライン対戦ルームの自動削除（任意）
-- ARCADE 用の Supabase プロジェクトの SQL Editor で実行する（何度実行しても安全）。
--
-- 両者が同時に退出した・ブラウザが落ちた等で残った rooms / room_messages の行を
-- 「最終更新から 6 時間以上たち、かつ作成からも 6 時間以上たったもの」だけ削除する。
-- 進行中のルームには触れない。
--
-- クライアント側でも netplay.js の NETPLAY.sweepStale()（ルーム作成時に最大 10 分に 1 回）
-- が同じ条件で掃除しているので、この SQL は無くても動く。サーバ側で確実に
-- 毎時掃除したい場合だけ実行する。
--
-- 前提: supabase_migrate_v4.sql（rooms）と supabase_migrate_v5.sql（room_messages）。
-- ============================================================

-- 1) 掃除用の関数（SECURITY DEFINER: RLS に関係なく所有者権限で削除する）
--    戻り値は削除した rooms の行数。
create or replace function public.arcade_sweep_rooms()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer := 0;
begin
  -- updated_at はブラウザの時計で書かれるので、時計が遅れている端末のルームは
  -- 作ったばかりでも古く見える。DB が付ける created_at も 6 時間以上前であることを
  -- 条件にして、作成から 6 時間未満のルームは絶対に消さない（greatest は NULL を無視する）。
  delete from public.rooms
   where greatest(updated_at, created_at) < now() - interval '6 hours';
  get diagnostics n = row_count;

  -- room_messages は v5 未実行の環境でも失敗しないようにする
  if to_regclass('public.room_messages') is not null then
    delete from public.room_messages
     where created_at < now() - interval '6 hours';
  end if;

  return n;
end;
$$;

-- 匿名キー（ブラウザ）からは呼べないようにする（pg_cron / SQL Editor からのみ実行）
revoke all on function public.arcade_sweep_rooms() from public;
revoke all on function public.arcade_sweep_rooms() from anon, authenticated;

-- 2) pg_cron で毎時実行（pg_cron が使えない環境ではスキップして失敗しない）
--    pg_cron は Supabase の Dashboard → Database → Extensions で有効化できる。
--    有効化していない場合は、ここで create extension を試み、失敗したら通知だけ出す。
do $$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      create extension if not exists pg_cron with schema pg_catalog;
    exception when others then
      raise notice 'pg_cron が使えないため定期実行は登録しませんでした（関数 arcade_sweep_rooms() は手動で実行できます）: %', sqlerrm;
      return;
    end;
  end if;

  -- 同名ジョブがあれば一度消してから登録し直す（何度実行しても 1 件だけになる）
  begin
    perform cron.unschedule(jobid) from cron.job where jobname = 'arcade_sweep_rooms';
    perform cron.schedule('arcade_sweep_rooms', '7 * * * *', 'select public.arcade_sweep_rooms();');
  exception when others then
    raise notice 'pg_cron へのジョブ登録に失敗しました: %', sqlerrm;
  end;
end;
$$;

-- 確認用:
--   select public.arcade_sweep_rooms();                       -- 手動で 1 回掃除（削除した rooms 行数）
--   select jobid, jobname, schedule from cron.job;             -- 登録されたジョブ
--   select * from cron.job_run_details order by start_time desc limit 5;  -- 実行履歴
-- 定期実行をやめる場合:
--   select cron.unschedule('arcade_sweep_rooms');
