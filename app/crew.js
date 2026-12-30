import { memory, scripted, textOf } from '../src/index.js'
import { artifactsOf } from '../src/content.js'

/**
 * Two agents: `lead` talks, remembers and hands on, `painter` makes pictures. They are the same with
 * a real provider and with a scripted one. `chat` is another model to talk with, that of someone who may not
 * want to pay for each message: so memory then goes by the words that texts share, and not by the provider.
 * Without a `provider` there are no pictures and no calls.
 */
export function crew(provider, simulated, chat) {
  const name = (real, other) => provider.model(simulated ? other : real)
  const models = {
    chat: chat ?? name('gpt-4o-mini', 'chat'),
    ...provider && { voice: name('gpt-realtime-mini', 'voice'), images: name('gpt-image-2', 'images'), embeddings: name('text-embedding-3-small', 'embeddings') },
    ...chat && { words: scripted().model('words') },
  }
  const recall = chat ? 'words' : 'embeddings'
  const remembers = memory({ model: recall })
  const extra = simulated ? {} : { extra: { quality: 'low' } }
  const tools = [
    {
      name: 'ask_painter', needs: ['painter'], description: 'Asks the painter for a picture and returns it. Say all it should show.',
      parameters: { type: 'object', required: ['request'], properties: { request: { type: 'string' } } },
      async run({ request }, { ask }) { const { text, artifacts } = await ask('painter', request); return [text, ...artifacts.slice(-1)] },
    },
    {
      name: 'paint', needs: ['model:images'], description: 'Paints a new picture.',
      parameters: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } },
      async run({ prompt }, { call }) { const { images: [image] } = await call('image', { model: 'images', prompt, size: '1024x1024', ...extra }); return [`Painted as ${image.id}.`, image] },
    },
    {
      name: 'repaint', needs: ['model:images'], description: 'Changes a picture made before. `picture` is its id.',
      parameters: { type: 'object', required: ['picture', 'change'], properties: { picture: { type: 'string' }, change: { type: 'string' } } },
      async run({ picture, change }, { call }) {
        const { images: [image] } = await call('image', { model: 'images', prompt: change, images: [{ id: picture, media: 'image/png' }], size: '1024x1024', ...extra })
        return [`Painted as ${image.id}.`, image]
      },
    },
  ]
  return {
    models, tools, plugins: [remembers],
    async setup(runtime) {
      const editing = ['read_interface', 'edit_interface', 'apply_interface']
      await runtime.agent('lead', {
        model: 'chat', voice: provider ? 'voice' : undefined, tools: [...provider ? ['ask_painter'] : [], ...editing], grants: ['interface', `model:${recall}`, ...provider ? ['painter', 'model:images'] : []],
        system: `You are the lead. Be brief. ${provider ? 'Give pictures to the painter with ask_painter, and say what you remember of the subject.' : 'You cannot paint or be called: for that the user has to add an OpenAI key.'} You can change the interface you are shown in: read it, edit a draft, then apply it.`,
      })
      if (provider) await runtime.agent('painter', { model: 'chat', tools: ['paint', 'repaint'], grants: ['model:images'], parent: 'lead', system: 'You are the painter. Paint what you are asked for with your tools, then say in a few words what it shows.' })
      if (!runtime.savedKeys().some(key => key.startsWith('memory:') && runtime.saved(key).model === recall)) await remembers.remember(runtime, 'lead', 'The fox Lisa has russet fur and a cream belly.')
    },
  }
}

const last = ({ messages }, role) => messages.findLast(message => message.role === role)

/** The scripted crew: it paints when asked to paint, repaints once, and turns the page violet if asked. */
export function demo(options = {}) {
  return scripted({
    ...options,
    chat(request) {
      const { system = '', messages } = request
      const results = messages.at(-1).role === 'tool' ? messages.at(-1).results : null
      if (system.startsWith('You are the painter')) {
        if (!results) return { calls: [{ name: 'paint', args: { prompt: textOf(last(request, 'user')) } }] }
        const [picture] = artifactsOf(results[0].parts)
        return results[0].name === 'paint' ? { text: 'A first version. ', calls: [{ name: 'repaint', args: { picture: picture.id, change: 'warmer light' } }] } : 'It is painted, in warmer light.'
      }
      const users = messages.filter(({ role }) => role === 'user').map(textOf)
      const memory = users.findLast(said => said.startsWith('[From memory'))?.split('\n- ')[1] ?? ''
      const asked = users.findLast(said => !said.startsWith('[')) ?? ''
      const answers = messages.slice(messages.findLastIndex(message => message.role === 'user' && textOf(message) === asked)).filter(({ role }) => role === 'tool').flatMap(({ results }) => results)
      if (answers.at(-1)?.error) return `That did not work: ${textOf(answers.at(-1))}`
      if (/paint/i.test(asked)) return answers.length ? `Here it is. ${memory}` : { text: 'I will ask the painter. ', calls: [{ name: 'ask_painter', args: { request: `${asked} ${memory}`.trim() } }] }
      if (/violet/i.test(asked)) return [
        { calls: [{ name: 'edit_interface', args: { name: 'theme.css', whole: true, new: 'body { background: rebeccapurple; color: white }' } }] },
        { calls: [{ name: 'apply_interface', args: { note: 'A violet page' } }] },
        'The page is violet now.',
      ][Math.min(answers.length, 2)]
      return `You said: ${asked}`
    },
    voice: [
      { hears: 'Tell me a long story about the sea.', says: 'Once there was a sea so wide that no gull had seen both of its shores. '.repeat(4), ms: 16000 },
      { hears: 'Stop. Paint the fox instead.', calls: [{ name: 'ask_painter', args: { request: 'Paint the fox' } }], then: { says: 'The painter is done. {result}', ms: 2000 } },
    ],
  })
}
