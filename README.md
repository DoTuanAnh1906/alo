# Doxygen Remote Scan

Extension VS Code giúp trigger Doxygen scan từ devserver lên toolserver.

## Cài đặt

1. Cài file `.vsix` được build (xem bên dưới).
2. Mở VS Code trên devserver.
3. `Ctrl+Shift+P` → `Extensions: Install from VSIX...` → chọn file `.vsix`.

## Cấu hình

- `doxygenRemoteScan.toolserverUrl`: URL của API toolserver, ví dụ `http://192.168.56.1:8000`.

## Sử dụng

1. Mở panel `Doxygen Remote Scan` trong Explorer.
2. Nhập:
   - Devserver host/IP
   - Devserver user
   - Source path trên devserver
3. Bấm **Send to toolserver**.
4. Panel sẽ hiển thị:
   - Số job đang queued/running.
   - Trạng thái từng job.
   - Sau khi xong, đường dẫn file output đã được tải về devserver:
     - Mặc định lưu dưới `${workspaceFolder}/.doxygen-remote-scan/output_<job_id>.txt`
     - Nếu không có workspace, sẽ lưu tại `~/doxygen-remote-scan/output_<job_id>.txt`.

