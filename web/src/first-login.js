// Shared first-login screen. Call before mounting business views.
export function firstLogin(change, exit) {
  const screen = document.createElement('main');
  screen.className = 'ws-auth-screen';
  screen.innerHTML = `<section class="ws-auth-card">
    <h2>최초 로그인 · 비밀번호 변경</h2>
    <p>계속하려면 현재 비밀번호와 다른 새 비밀번호를 설정하세요.</p>
    <form method="post">
      <div class="ws-auth-field"><label>현재 비밀번호<input type="password" required autocomplete="current-password"></label></div>
      <div class="ws-auth-field"><label>새 비밀번호 (8자 이상)<input type="password" required minlength="8" maxlength="1024" autocomplete="new-password"></label></div>
      <div class="ws-auth-field"><label>새 비밀번호 확인<input type="password" required minlength="8" maxlength="1024" autocomplete="new-password"></label></div>
      <p class="ws-auth-feedback" role="alert"></p>
      <button type="submit">변경 후 다시 로그인</button>
      <button type="button">로그아웃</button>
    </form></section>`;
  const form = screen.querySelector('form');
  const [current, next, repeat] = form.querySelectorAll('input');
  const [save, logout] = form.querySelectorAll('button');
  const error = form.querySelector('[role=alert]');
  logout.onclick = () => exit();
  form.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled) return;
    if (next.value !== repeat.value) { error.textContent = '새 비밀번호가 일치하지 않습니다.'; return; }
    if (next.value === current.value) { error.textContent = '현재 비밀번호와 다르게 입력하세요.'; return; }
    save.disabled = true;
    try {
      await change({current_password:current.value,new_password:next.value,confirm_password:repeat.value});
      form.reset();
      await exit();
    } catch {
      error.textContent = '변경하지 못했습니다. 현재 비밀번호와 새 비밀번호 규칙을 확인하세요.';
      save.disabled = false;
    }
  };
  document.body.replaceChildren(screen);
  current.focus();
}
