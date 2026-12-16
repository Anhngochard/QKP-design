-- Cài đặt chỉ Worker đọc được, không lộ qua API bảng. Hiện dùng cho quyền đọc
-- Google Drive của trang "Thư viện Drive".
create table if not exists app_settings (
  key text primary key,
  value text not null,
  updated_at text not null
);
